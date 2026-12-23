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

describe("crash and restart recovery", () => {
  it("re-enqueues a crashed job while attempts remain and exhausts it at the cap", async () => {
    const harness = buildHarness({ workflow: { kind: "failed", message: "agent crashed" } });
    try {
      seedFailingPr(harness.db, 300, "sha-300");
      harness.jobQueue.enqueueIfMissing({
        prNumber: 300,
        headSha: "sha-300",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      harness.jobQueue.claimNext({
        ownerId: "crashed-instance",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });
      harness.clock.set("2026-12-20T00:10:00.000Z");

      await harness.runner.start();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await harness.runner.stop("recovery_cap_test");

      // Attempt 2 (post-recovery) also failed → attempt cap reached → exhausted.
      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 300, "sha-300")
      );
      expect(job?.status).toBe("exhausted");
      expect(job?.outcome).toBe("attempt_cap");
      expect(job?.attempts).toBe(2);

      // No further cycles re-trigger an exhausted job.
      await harness.runner.runCycle();
      expect(harness.workflowCalls).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  it("does not re-trigger a PR with a pending push intent after recovery", async () => {
    const harness = buildHarness();
    try {
      seedFailingPr(harness.db, 310, "sha-310");
      seedPendingPushIntent(harness.db, 310, "pr-310-f0-ws", "sha-310");

      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);

      expect(harness.workflowCalls).toHaveLength(0);
      const counts = harness.jobQueue.counts();
      expect(counts.pending + counts.running + counts.succeeded).toBe(0);
    } finally {
      harness.cleanup();
    }
  });

  it("does not re-trigger a PR whose previous run was interrupted (awaiting reconciliation)", async () => {
    const harness = buildHarness();
    try {
      seedFailingPr(harness.db, 320, "sha-320");
      // Simulate Task 6.2 leaving an interrupted run behind after a crash.
      const { OrchestrationRunsRepository } = await import(
        "../src/db/repositories/orchestration-runs"
      );
      const repo = new OrchestrationRunsRepository(harness.db);
      repo.createIfMissing({
        omegaRunId: "run-interrupted-320",
        workflowId: "pr-nightwatch-orchestration",
        prNumber: 320,
        findingIndex: 0,
        runStorePath: null,
        status: "interrupted",
        now: harness.clock.now(),
        eventType: "workflow_interrupted",
        eventMessage: "Simulated crash interruption",
        eventDedupeKey: "workflow_interrupted:run-interrupted-320",
      });

      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);

      // The runner waits for reconciliation instead of starting a duplicate fix.
      expect(harness.workflowCalls).toHaveLength(0);
      const run = harness.db
        .prepare("SELECT status FROM orchestration_runs WHERE omega_run_id = ?")
        .get("run-interrupted-320") as { status: string };
      expect(run.status).toBe("interrupted");
    } finally {
      harness.cleanup();
    }
  });

  it("restores an expired lease to pending and continues with the next attempt", async () => {
    const harness = buildHarness({ workflow: { kind: "waiting" } });
    try {
      seedFailingPr(harness.db, 330, "sha-330");
      harness.jobQueue.enqueueIfMissing({
        prNumber: 330,
        headSha: "sha-330",
        maxAttempts: 3,
        now: "2026-12-20T00:00:00.000Z",
      });
      harness.jobQueue.claimNext({
        ownerId: "crashed-instance",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });
      harness.clock.set("2026-12-20T00:10:00.000Z");

      await harness.runner.start();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await harness.runner.stop("recovery_continue_test");

      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 330, "sha-330")
      );
      expect(job?.status).toBe("succeeded");
      expect(job?.outcome).toBe("stopped_at_approval");
      expect(job?.attempts).toBe(2);
      expect(harness.workflowCalls).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  it("keeps approval records untouched when a waiting run survives a restart", async () => {
    const harness = buildHarness();
    try {
      seedFailingPr(harness.db, 340, "sha-340");
      seedWaitingApprovalRun(harness.db, 340, "run-survivor-340", harness.clock);
      seedPushApproval(
        harness.db,
        "run-survivor-340",
        "github-push-approval",
        340,
        "pr-340-f0-ws"
      );
      const approvalsBefore = countPushApprovals(harness.db);

      await harness.runner.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await harness.runner.stop("restart_approvals_test");
      await harness.runner.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await harness.runner.stop("restart_approvals_test_2");

      expect(countPushApprovals(harness.db)).toBe(approvalsBefore);
      expect(harness.workflowCalls).toHaveLength(0);
      const approval = harness.db
        .prepare(
          "SELECT decision, approved_by FROM push_approvals WHERE omega_run_id = ?"
        )
        .get("run-survivor-340") as { decision: string; approved_by: string };
      expect(approval.decision).toBe("approved");
      expect(approval.approved_by).toBe("tester");
    } finally {
      harness.cleanup();
    }
  });
});