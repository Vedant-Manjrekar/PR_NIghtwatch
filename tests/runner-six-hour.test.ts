import { describe, expect, it } from "vitest";
import {
  buildHarness,
  countPushApprovals,
  seedCiChecks,
  seedFailingPr,
  seedOpenPr,
  seedPushApproval,
  seedWaitingApprovalRun,
} from "./runner-test-utils";
import { createJobKey } from "../src/lib/runner/job-queue";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const CYCLES = 180; // 180 × 120s = exactly six hours of polling

/**
 * Six-hour runner simulation with an injected clock: 180 poll cycles at the
 * 120-second default interval, driven entirely by FakeClock (no real waiting).
 */
describe("six-hour supervised runner simulation (injected clock)", () => {
  it("polls 180 times over six simulated hours without duplicate work", async () => {
    const harness = buildHarness({
      config: { runnerPollIntervalMs: 120_000 },
      workflow: { kind: "waiting" },
    });
    try {
      seedFailingPr(harness.db, 200, "sha-200");

      let elapsedMs = 0;
      for (let cycle = 0; cycle < CYCLES; cycle += 1) {
        await harness.runner.runCycle();
        await harness.runner.drainWorkers(5_000);
        harness.clock.advance(120_000);
        elapsedMs += 120_000;
      }

      expect(elapsedMs).toBe(SIX_HOURS_MS);
      const snapshot = harness.runner.healthSnapshot();
      expect(snapshot.pollCount).toBe(CYCLES);
      expect(snapshot.uptimeMs).toBe(SIX_HOURS_MS);
      expect(snapshot.circuitBreaker.state).toBe("closed");
      expect(snapshot.consecutiveCycleFailures).toBe(0);
      expect(snapshot.lastError).toBeNull();

      // Exactly one job and one workflow start for the failing head SHA —
      // 179 subsequent polls deduplicated instead of re-triggering.
      expect(harness.workflowCalls).toHaveLength(1);
      const counts = harness.jobQueue.counts();
      expect(counts.succeeded).toBe(1);
      expect(counts.pending).toBe(0);
      expect(counts.running).toBe(0);
      expect(counts.exhausted).toBe(0);

      // Next poll time advanced exactly six hours from the first poll.
      const firstPoll = harness.sink
        .records()
        .find((record) => record.event === "runner.cycle_complete");
      expect(firstPoll).toBeDefined();
      expect(snapshot.nextPollAt).toBe(
        new Date(harness.clock.nowMs()).toISOString()
      );

      // Structured logging captured every cycle.
      const cycleEvents = harness.sink
        .records()
        .filter((record) => record.event === "runner.cycle_complete");
      expect(cycleEvents).toHaveLength(CYCLES);

      // No approval was ever created or changed by the runner.
      expect(countPushApprovals(harness.db)).toBe(0);
    } finally {
      harness.cleanup();
    }
  });

  it("reacts to a head-SHA change mid-run and still stops at approval", async () => {
    const harness = buildHarness({
      config: { runnerPollIntervalMs: 120_000 },
      workflow: { kind: "waiting" },
    });
    try {
      seedFailingPr(harness.db, 210, "sha-v1");

      // Hours 0–2: the first commit is fixed up to the approval gate.
      for (let cycle = 0; cycle < 60; cycle += 1) {
        await harness.runner.runCycle();
        await harness.runner.drainWorkers(5_000);
        harness.clock.advance(120_000);
      }
      expect(harness.workflowCalls).toHaveLength(1);

      // Hour 3: contributor pushes a new commit; CI fails again.
      seedOpenPr(harness.db, 210, "sha-v2");
      seedCiChecks(harness.db, 210, "sha-v2", "failing");

      // Hours 3–6: the new SHA gets exactly one workflow start.
      for (let cycle = 0; cycle < 90; cycle += 1) {
        await harness.runner.runCycle();
        await harness.runner.drainWorkers(5_000);
        harness.clock.advance(120_000);
      }

      expect(harness.workflowCalls).toHaveLength(2);
      const v1 = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 210, "sha-v1")
      );
      const v2 = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 210, "sha-v2")
      );
      expect(v1?.outcome).toBe("stopped_at_approval");
      expect(v2?.outcome).toBe("stopped_at_approval");
      expect(v2?.status).toBe("succeeded");
      expect(countPushApprovals(harness.db)).toBe(0);
      expect(harness.runner.healthSnapshot().pollCount).toBe(150);
    } finally {
      harness.cleanup();
    }
  });

  it("keeps existing approvals intact and never re-triggers a waiting run", async () => {
    const harness = buildHarness({
      config: { runnerPollIntervalMs: 120_000 },
    });
    try {
      // A PR already parked at the human approval gate from a previous run.
      seedFailingPr(harness.db, 220, "sha-waiting");
      seedWaitingApprovalRun(harness.db, 220, "run-waiting-220", harness.clock);
      seedPushApproval(
        harness.db,
        "run-waiting-220",
        "github-push-approval",
        220,
        "pr-220-f0-ws"
      );
      const approvalsBefore = countPushApprovals(harness.db);

      for (let cycle = 0; cycle < CYCLES; cycle += 1) {
        await harness.runner.runCycle();
        harness.clock.advance(120_000);
      }

      // The runner never starts a second workflow for a PR awaiting approval.
      expect(harness.workflowCalls).toHaveLength(0);
      expect(countPushApprovals(harness.db)).toBe(approvalsBefore);
      const run = harness.db
        .prepare("SELECT status FROM orchestration_runs WHERE omega_run_id = ?")
        .get("run-waiting-220") as { status: string };
      expect(run.status).toBe("waiting_approval");
      expect(harness.jobQueue.counts().succeeded).toBe(0);
    } finally {
      harness.cleanup();
    }
  });

  it("survives transient sync failures inside the six-hour window via the circuit breaker", async () => {
    let failing = true;
    const harness = buildHarness({
      config: {
        runnerPollIntervalMs: 120_000,
        runnerCycleFailureThreshold: 3,
        runnerCircuitCooldownMs: 30 * 60_000, // 30 min
      },
      sync: async () => {
        if (failing) {
          throw new Error("GitHub API temporarily unavailable");
        }
      },
      workflow: { kind: "waiting" },
    });
    try {
      seedFailingPr(harness.db, 230, "sha-230");

      // Minutes 0–4: three consecutive failures open the breaker.
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await harness.runner.runCycle();
        harness.clock.advance(120_000);
      }
      expect(harness.runner.healthSnapshot().circuitBreaker.state).toBe("open");

      // Minutes 6–32: cycles are skipped while the breaker is open (no sync hits).
      const syncCallsAtOpen = harness.syncCalls;
      for (let cycle = 0; cycle < 14; cycle += 1) {
        const summary = await harness.runner.runCycle();
        expect(summary.blockedReason).toBe("circuit_open");
        harness.clock.advance(120_000);
      }
      expect(harness.syncCalls).toBe(syncCallsAtOpen);

      // Minute 36: cooldown elapses; the half-open probe succeeds and closes it.
      failing = false;
      harness.clock.advance(2 * 60_000);
      await harness.runner.runCycle();
      const snapshot = harness.runner.healthSnapshot();
      expect(snapshot.circuitBreaker.state).toBe("closed");
      expect(snapshot.consecutiveCycleFailures).toBe(0);

      // The remaining simulated hours run normally (3 + 14 + 1 + 162 = 180).
      for (let cycle = 0; cycle < 162; cycle += 1) {
        await harness.runner.runCycle();
        await harness.runner.drainWorkers(5_000);
        harness.clock.advance(120_000);
      }
      const final = harness.runner.healthSnapshot();
      expect(final.pollCount).toBe(180);
      expect(final.uptimeMs).toBe(SIX_HOURS_MS);
      expect(harness.workflowCalls).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });
});