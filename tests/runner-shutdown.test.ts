import { describe, expect, it } from "vitest";
import {
  buildHarness,
  countPushApprovals,
  seedFailingPr,
  seedPendingPushIntent,
  seedPushApproval,
  seedWaitingApprovalRun,
} from "./runner-test-utils";
import { createJobKey } from "../src/lib/runner/job-queue";

describe("graceful shutdown", () => {
  it("drains in-flight jobs and stops cleanly", async () => {
    const harness = buildHarness({
      config: { runnerShutdownDrainMs: 5_000 },
      workflow: { kind: "waiting" },
    });
    try {
      seedFailingPr(harness.db, 50, "sha-50");
      await harness.runner.start();
      // Let the first cycle + worker run.
      await new Promise((resolve) => setTimeout(resolve, 30));
      await harness.runner.stop("test_drain");

      const snapshot = harness.runner.healthSnapshot();
      expect(snapshot.status).toBe("stopped");
      expect(harness.workflowCalls).toHaveLength(1);
      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 50, "sha-50")
      );
      expect(job?.status).toBe("succeeded");
      expect(job?.outcome).toBe("stopped_at_approval");
      const events = harness.sink
        .records()
        .map((record) => record.event);
      expect(events).toContain("runner.shutdown_started");
      expect(events).toContain("runner.shutdown_complete");
    } finally {
      harness.cleanup();
    }
  });

  it("bounds the drain window and leaves running job leases to expire", async () => {
    const harness = buildHarness({
      config: { runnerShutdownDrainMs: 20, runnerJobLeaseMs: 2_700_000 },
      workflow: { kind: "neverResolve" },
    });
    try {
      seedFailingPr(harness.db, 51, "sha-51");
      await harness.runner.start();
      await new Promise((resolve) => setTimeout(resolve, 30));

      const startedAt = Date.now();
      await harness.runner.stop("test_drain_expired");
      const elapsed = Date.now() - startedAt;

      // Bounded: stop must not wait forever on the hung workflow.
      expect(elapsed).toBeLessThan(5_000);
      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 51, "sha-51")
      );
      // Job remains running with a lease; recovery owns the outcome later.
      expect(job?.status).toBe("running");
      expect(job?.claimedBy).toContain("test-instance");
      const events = harness.sink.records().map((record) => record.event);
      expect(events).toContain("runner.shutdown_drain_expired");
    } finally {
      harness.cleanup();
    }
  });

  it("preserves pending approvals and push intents across shutdown and restart", async () => {
    const harness = buildHarness();
    try {
      seedFailingPr(harness.db, 52, "sha-52");
      seedWaitingApprovalRun(harness.db, 52, "run-pending-52", harness.clock);
      seedPushApproval(
        harness.db,
        "run-pending-52",
        "github-push-approval",
        52,
        "pr-52-f0-ws"
      );
      seedPendingPushIntent(harness.db, 52, "pr-52-f0-ws", "sha-52");
      const approvalsBefore = countPushApprovals(harness.db);

      await harness.runner.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await harness.runner.stop("restart_test");

      expect(countPushApprovals(harness.db)).toBe(approvalsBefore);
      const intent = harness.db
        .prepare("SELECT status FROM push_intents WHERE pr_number = 52")
        .get() as { status: string };
      expect(intent.status).toBe("pending");

      // Restart: a fresh runner instance on the same DB must not disturb the
      // approval, must not re-trigger the PR (active run + pending intent),
      // and must never push.
      const restarted = buildHarness({ dbPath: harness.dbPath });
      try {
        await restarted.runner.runCycle();
        await restarted.runner.drainWorkers(5_000);
        expect(restarted.workflowCalls).toHaveLength(0);
        expect(countPushApprovals(restarted.db)).toBe(approvalsBefore);
        const intentAfter = restarted.db
          .prepare("SELECT status FROM push_intents WHERE pr_number = 52")
          .get() as { status: string };
        expect(intentAfter.status).toBe("pending");
      } finally {
        restarted.cleanup();
      }
    } finally {
      harness.cleanup();
    }
  });

  it("recovers jobs from a crashed instance on restart without retrying pushes", async () => {
    const harness = buildHarness({ workflow: { kind: "waiting" } });
    try {
      // Simulate a crashed process: job claimed, lease expired, one attempt used.
      seedFailingPr(harness.db, 53, "sha-53");
      harness.jobQueue.enqueueIfMissing({
        prNumber: 53,
        headSha: "sha-53",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      const claim = harness.jobQueue.claimNext({
        ownerId: "crashed-instance",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });
      expect(claim?.attempts).toBe(1);
      harness.clock.set("2026-12-20T00:10:00.000Z"); // lease long expired

      await harness.runner.start();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await harness.runner.stop("recovery_test");

      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 53, "sha-53")
      );
      // Recovered to pending on startup, then re-executed (attempt 2 of 2).
      expect(job?.status).toBe("succeeded");
      expect(job?.outcome).toBe("stopped_at_approval");
      expect(job?.attempts).toBe(2);
      const events = harness.sink
        .records()
        .map((record) => record.event);
      expect(events).toContain("runner.recovered_expired_job_leases");
    } finally {
      harness.cleanup();
    }
  });
});