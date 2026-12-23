import { describe, expect, it } from "vitest";
import { buildHarness, seedFailingPr } from "./runner-test-utils";
import { createJobKey } from "../src/lib/runner/job-queue";

describe("bounded execution budgets and agent timeouts", () => {
  it("marks a job failed (terminal) when the workflow exceeds the budget", async () => {
    const harness = buildHarness({
      config: { runnerJobBudgetMs: 25 }, // 25ms real-time budget
      workflow: { kind: "neverResolve" },
    });
    try {
      seedFailingPr(harness.db, 400, "sha-400");
      await harness.runner.runCycle();
      // The hung workflow cannot finish; drain must still complete within the
      // wall-clock bound because the budget timer fires first.
      const drained = await harness.runner.drainWorkers(5_000);
      expect(drained).toBe(true);

      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 400, "sha-400")
      );
      expect(job?.status).toBe("failed");
      expect(job?.outcome).toBe("budget_exceeded");
      expect(job?.attempts).toBe(1);

      const events = harness.sink.records().map((record) => record.event);
      expect(events).toContain("runner.job_budget_exceeded");

      // Terminal for this job key: later cycles never retry it.
      const callsBefore = harness.workflowCalls.length;
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);
      expect(harness.workflowCalls).toHaveLength(callsBefore);
      const after = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 400, "sha-400")
      );
      expect(after?.status).toBe("failed");
    } finally {
      harness.cleanup();
    }
  });

  it("reschedules a failed workflow attempt with backoff and retries within the cap", async () => {
    let attempt = 0;
    const harness = buildHarness({
      config: {
        runnerJobAttemptCap: 3,
        runnerJobBackoffBaseMs: 60_000,
      },
      workflowRunner: async (input) => {
        attempt += 1;
        harness.workflowCalls.push({ prNumber: input.prNumber, findingIndex: 0 });
        if (attempt < 3) {
          throw new Error(`transient agent failure #${attempt}`);
        }
        return { runId: "run-recovered", status: "waiting", steps: [] };
      },
    });
    try {
      seedFailingPr(harness.db, 410, "sha-410");
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);

      // First attempt failed → pending with 60s backoff.
      let job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 410, "sha-410")
      );
      expect(job?.status).toBe("pending");
      expect(job?.attempts).toBe(1);
      expect(job?.availableAt).toBe(
        new Date(harness.clock.nowMs() + 60_000).toISOString()
      );

      // Still within the backoff window → not claimable yet.
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);
      expect(harness.workflowCalls).toHaveLength(1);

      // Past the backoff window → second attempt fails → 120s backoff.
      harness.clock.advance(60_000);
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);
      job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 410, "sha-410")
      );
      expect(job?.status).toBe("pending");
      expect(job?.attempts).toBe(2);
      expect(job?.availableAt).toBe(
        new Date(harness.clock.nowMs() + 120_000).toISOString()
      );
      expect(harness.workflowCalls).toHaveLength(2);

      // Third attempt succeeds and stops at the approval gate.
      harness.clock.advance(120_000);
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);
      job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 410, "sha-410")
      );
      expect(job?.status).toBe("succeeded");
      expect(job?.outcome).toBe("stopped_at_approval");
      expect(job?.attempts).toBe(3);
      expect(harness.workflowCalls).toHaveLength(3);
    } finally {
      harness.cleanup();
    }
  });

  it("does not retry a push-side effect: budget failure never resumes or approves", async () => {
    const harness = buildHarness({
      config: { runnerJobBudgetMs: 20 },
      workflow: { kind: "neverResolve" },
    });
    try {
      seedFailingPr(harness.db, 420, "sha-420");
      await harness.runner.runCycle();
      await harness.runner.drainWorkers(5_000);

      // The only external action recorded is the single workflow start.
      expect(harness.workflowCalls).toHaveLength(1);
      // No approvals, push intents, or push executions were created.
      for (const table of ["push_approvals", "push_intents", "push_executions"]) {
        const row = harness.db
          .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
          .get() as { count: number };
        expect(row.count).toBe(0);
      }
      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 420, "sha-420")
      );
      expect(job?.outcome).toBe("budget_exceeded");
    } finally {
      harness.cleanup();
    }
  });
});