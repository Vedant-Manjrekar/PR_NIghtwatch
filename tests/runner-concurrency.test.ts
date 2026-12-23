import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDatabase } from "../src/db/client";
import {
  buildHarness,
  createTmpDir,
  makeConfig,
  seedFailingPr,
} from "./runner-test-utils";
import { FakeClock } from "../src/lib/recovery/clock";
import { RunnerJobQueue } from "../src/lib/runner/job-queue";
import { RunnerLogger } from "../src/lib/runner/structured-logger";
import { SupervisedRunner } from "../src/lib/runner/runner";
import { createJobKey } from "../src/lib/runner/job-queue";
import type { RunnerJob } from "../src/lib/runner/types";

interface SharedState {
  workflowCalls: number[];
  syncCalls: number;
}

function buildSecondRunner(options: {
  dbPath: string;
  instanceId: string;
  state: SharedState;
  config: ReturnType<typeof makeConfig>;
  clock: FakeClock;
}) {
  const db = createDatabase(options.dbPath);
  const logger = new RunnerLogger({});
  const jobQueue = new RunnerJobQueue(db);
  const runner = new SupervisedRunner({
    db,
    config: options.config,
    clock: options.clock,
    logger,
    instanceId: options.instanceId,
    sync: async () => {
      options.state.syncCalls += 1;
    },
    workflowRunner: async (input) => {
      options.state.workflowCalls.push(input.prNumber);
      return { runId: `run-${input.prNumber}`, status: "waiting", steps: [] };
    },
    sleep: async () => undefined,
    jobQueue,
    diskGuard: null,
    workspaceGc: null,
    healthServer: null,
    registerSignals: false,
  });
  return { runner, db };
}

describe("concurrent runner instances", () => {
  it("deduplicates jobs and serializes work across processes sharing one DB", async () => {
    const tmpDir = createTmpDir();
    const dbPath = path.join(tmpDir, "shared-runner.db");
    const state: SharedState = { workflowCalls: [], syncCalls: 0 };
    const clock = new FakeClock();
    const config = makeConfig({
      databasePath: dbPath,
      runnerPollIntervalMs: 120_000,
    });

    const harnessA = buildHarness({
      dbPath,
      clock,
      config: { runnerPollIntervalMs: 120_000 },
      workflow: { kind: "waiting" },
    });
    const second = buildSecondRunner({
      dbPath,
      instanceId: "instance-b",
      state,
      config,
      clock,
    });

    try {
      seedFailingPr(harnessA.db, 30, "sha-30");
      seedFailingPr(harnessA.db, 31, "sha-31");

      // Both instances poll "simultaneously" (interleaved awaits).
      await Promise.all([
        harnessA.runner.runCycle(),
        second.runner.runCycle(),
      ]);
      await Promise.all([
        harnessA.runner.drainWorkers(5_000),
        second.runner.drainWorkers(5_000),
      ]);

      // Exactly one job per PR despite two pollers.
      const jobCount = harnessA.db
        .prepare("SELECT COUNT(*) AS count FROM runner_jobs")
        .get() as { count: number };
      expect(jobCount.count).toBe(2);

      // Exactly one workflow execution per PR (per-PR serialization + dedupe).
      const sortedCalls = [...state.workflowCalls].sort((a, b) => a - b);
      const harnessACalls = harnessA.workflowCalls.map((call) => call.prNumber);
      const allCalls = [...harnessACalls, ...sortedCalls].sort((a, b) => a - b);
      expect(new Set(allCalls).size).toBe(2);
      expect(allCalls).toHaveLength(2);

      for (const pr of [30, 31]) {
        const job = harnessA.jobQueue.findByKey(
          createJobKey("pr_fix_workflow", pr, `sha-${pr}`)
        );
        expect(job?.status).toBe("succeeded");
        expect(job?.outcome).toBe("stopped_at_approval");
      }

      // A second polling round from both instances enqueues nothing new.
      await Promise.all([
        harnessA.runner.runCycle(),
        second.runner.runCycle(),
      ]);
      await Promise.all([
        harnessA.runner.drainWorkers(5_000),
        second.runner.drainWorkers(5_000),
      ]);
      const finalCount = harnessA.db
        .prepare("SELECT COUNT(*) AS count FROM runner_jobs")
        .get() as { count: number };
      expect(finalCount.count).toBe(2);
    } finally {
      second.db.close();
      harnessA.cleanup();
    }
  });

  it("keeps per-PR serialization when two instances race for the same PR", async () => {
    const tmpDir = createTmpDir();
    const dbPath = path.join(tmpDir, "race.db");
    const state: SharedState = { workflowCalls: [], syncCalls: 0 };
    const clock = new FakeClock();
    const config = makeConfig({ databasePath: dbPath });

    const harnessA = buildHarness({
      dbPath,
      clock,
      config: {},
      workflow: { kind: "waiting" },
    });
    const second = buildSecondRunner({
      dbPath,
      instanceId: "instance-b",
      state,
      config,
      clock,
    });

    try {
      seedFailingPr(harnessA.db, 40, "sha-40");

      // Manually claim from instance A first, then let B poll.
      const queueA = new RunnerJobQueue(harnessA.db);
      queueA.enqueueIfMissing({
        prNumber: 40,
        headSha: "sha-40",
        maxAttempts: 2,
        now: clock.now(),
      });
      const claimed = queueA.claimNext({
        ownerId: "instance-a",
        now: clock.now(),
        leaseMs: 600_000,
      });
      expect(claimed).not.toBeNull();

      await second.runner.runCycle();
      await second.runner.drainWorkers(5_000);

      // Instance B must not execute the leased job.
      expect(state.workflowCalls).toHaveLength(0);
      const job = harnessA.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 40, "sha-40")
      ) as RunnerJob | null;
      expect(job?.status).toBe("running");
      expect(job?.claimedBy).toBe("instance-a");
    } finally {
      second.db.close();
      harnessA.cleanup();
    }
  });
});