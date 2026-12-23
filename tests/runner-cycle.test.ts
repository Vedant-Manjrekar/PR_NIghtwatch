import { describe, expect, it } from "vitest";
import {
  buildHarness,
  seedFailingPr,
  seedOpenPr,
  seedCiChecks,
  seedPendingPushIntent,
  seedPushApproval,
  seedWaitingApprovalRun,
  countPushApprovals,
  waitForReal,
} from "./runner-test-utils";
import { createJobKey } from "../src/lib/runner/job-queue";

describe("SupervisedRunner poll cycle", () => {
  it("syncs, enqueues a job for a failing PR, and stops at the approval gate", async () => {
    const harness = buildHarness({ workflow: { kind: "waiting" } });
    try {
      seedFailingPr(harness.db, 1, "sha-1");

      const summary = await harness.runner.runCycle();
      expect(summary.synced).toBe(true);
      expect(summary.enqueued).toBe(1);
      expect(harness.syncCalls).toBe(1);

      await harness.runner.drainWorkers(5_000);

      expect(harness.workflowCalls).toEqual([{ prNumber: 1, findingIndex: 0 }]);
      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 1, "sha-1")
      );
      expect(job?.status).toBe("succeeded");
      expect(job?.outcome).toBe("stopped_at_approval");
      expect(job?.omegaRunId).toBe("run-1");
      expect(job?.attempts).toBe(1);

      // Subsequent cycles never re-trigger the same head SHA.
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);
      expect(harness.workflowCalls).toHaveLength(1);
      expect(harness.jobQueue.counts().succeeded).toBe(1);
    } finally {
      harness.cleanup();
    }
  });

  it("enqueues a new job when the PR head SHA changes", async () => {
    const harness = buildHarness({ workflow: { kind: "waiting" } });
    try {
      seedFailingPr(harness.db, 2, "sha-old");
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);
      expect(harness.workflowCalls).toHaveLength(1);

      // New commit pushed to the same PR.
      seedOpenPr(harness.db, 2, "sha-new");
      seedCiChecks(harness.db, 2, "sha-new", "failing");
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);

      expect(harness.workflowCalls).toHaveLength(2);
      const newJob = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 2, "sha-new")
      );
      expect(newJob?.status).toBe("succeeded");
      expect(newJob?.outcome).toBe("stopped_at_approval");
    } finally {
      harness.cleanup();
    }
  });

  it("skips PRs that are not failing or are already being handled", async () => {
    const harness = buildHarness();
    try {
      // Passing PR → not eligible.
      seedOpenPr(harness.db, 10, "sha-10");
      seedCiChecks(harness.db, 10, "sha-10", "passing");

      // Pending CI → not eligible.
      seedOpenPr(harness.db, 11, "sha-11");
      seedCiChecks(harness.db, 11, "sha-11", "pending");

      // Closed PR → not eligible.
      seedOpenPr(harness.db, 12, "sha-12", { state: "closed" });
      seedCiChecks(harness.db, 12, "sha-12", "failing");

      // Failing PR with an active orchestration run → skipped (no duplicate fix).
      seedFailingPr(harness.db, 13, "sha-13");
      seedWaitingApprovalRun(harness.db, 13, "run-active-13", harness.clock);

      // Failing PR with a pending push intent → skipped.
      seedFailingPr(harness.db, 14, "sha-14");
      seedPendingPushIntent(harness.db, 14, "pr-14-f0-ws", "sha-14");

      // Failing PR with an active (leased, running) runner job → skipped.
      seedFailingPr(harness.db, 15, "sha-15");
      harness.jobQueue.enqueueIfMissing({
        prNumber: 15,
        headSha: "sha-15",
        maxAttempts: 2,
        now: harness.clock.now(),
      });
      const activeJob = harness.jobQueue.claimNext({
        ownerId: "another-instance",
        now: harness.clock.now(),
        leaseMs: 600_000,
      });
      expect(activeJob?.prNumber).toBe(15);

      // The only eligible PR.
      seedFailingPr(harness.db, 16, "sha-16");

      const summary = await harness.runner.runCycle();
      expect(summary.enqueued).toBe(1);
      await harness.runner.drainWorkers(5_000);

      expect(harness.workflowCalls).toEqual([{ prNumber: 16, findingIndex: 0 }]);
      const counts = harness.jobQueue.counts();
      expect(counts.succeeded).toBe(1); // PR 16
      expect(counts.running).toBe(1); // PR 15 owned by another instance
    } finally {
      harness.cleanup();
    }
  });

  it("never resumes, approves, or touches existing approvals", async () => {
    const harness = buildHarness();
    try {
      seedFailingPr(harness.db, 20, "sha-20");
      seedWaitingApprovalRun(harness.db, 20, "run-waiting-20", harness.clock);
      seedPushApproval(harness.db, "run-waiting-20", "github-push-approval", 20, "pr-20-f0-ws");
      const approvalsBefore = countPushApprovals(harness.db);

      // Also run cycles for a fresh failing PR to prove the runner only starts runs.
      seedFailingPr(harness.db, 21, "sha-21");
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);

      expect(countPushApprovals(harness.db)).toBe(approvalsBefore);
      // PR 20 has a waiting_approval run → never re-triggered.
      expect(harness.workflowCalls).toEqual([{ prNumber: 21, findingIndex: 0 }]);

      const waitingRun = harness.db
        .prepare("SELECT status, approval_decision FROM orchestration_runs WHERE omega_run_id = ?")
        .get("run-waiting-20") as { status: string; approval_decision: string | null };
      expect(waitingRun.status).toBe("waiting_approval");
      expect(waitingRun.approval_decision).toBeNull();

      // The workflow runner surface only ever starts runs; assert the job for
      // PR 21 stopped at the gate rather than completing/pushing.
      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 21, "sha-21")
      );
      expect(job?.outcome).toBe("stopped_at_approval");
    } finally {
      harness.cleanup();
    }
  });

  it("schedules the next poll from the configured interval", async () => {
    const harness = buildHarness({
      config: { runnerPollIntervalMs: 120_000 },
    });
    try {
      const before = harness.clock.nowMs();
      await harness.runner.runCycle();
      const snapshot = harness.runner.healthSnapshot();
      expect(snapshot.nextPollAt).toBe(
        new Date(before + 120_000).toISOString()
      );
      expect(snapshot.lastPollAt).toBe(harness.clock.now());
      expect(snapshot.pollCount).toBe(1);

      harness.clock.advance(120_000);
      await harness.runner.runCycle();
      const second = harness.runner.healthSnapshot();
      expect(second.pollCount).toBe(2);
      expect(second.nextPollAt).toBe(
        new Date(before + 240_000).toISOString()
      );
    } finally {
      harness.cleanup();
    }
  });

  it("runs a continuous loop on real timers and stops cleanly", async () => {
    const harness = buildHarness({
      config: { runnerPollIntervalMs: 20 },
    });
    try {
      await harness.runner.start();
      const polled = await waitForReal(
        () => harness.runner.healthSnapshot().pollCount >= 3,
        3_000
      );
      expect(polled).toBe(true);
      await harness.runner.stop("test_done");
      const snapshot = harness.runner.healthSnapshot();
      expect(snapshot.status).toBe("stopped");
      const countAtStop = snapshot.pollCount;
      // Loop must not keep polling after stop.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(harness.runner.healthSnapshot().pollCount).toBe(countAtStop);
    } finally {
      harness.cleanup();
    }
  });

  it("registers and removes signal handlers around start/stop", async () => {
    const harness = buildHarness({ registerSignals: true });
    try {
      const beforeTerm = process.listenerCount("SIGTERM");
      const beforeInt = process.listenerCount("SIGINT");
      await harness.runner.start();
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm + 1);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt + 1);
      await harness.runner.stop("test_signals");
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    } finally {
      harness.cleanup();
    }
  });
});