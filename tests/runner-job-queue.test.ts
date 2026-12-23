import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDatabase } from "../src/db/client";
import {
  computeJobBackoffMs,
  createJobKey,
  RunnerJobQueue,
} from "../src/lib/runner/job-queue";
import { buildHarness, createTmpDir } from "./runner-test-utils";

describe("RunnerJobQueue", () => {
  it("deduplicates jobs by (job type, PR, head SHA) key", () => {
    const harness = buildHarness();
    try {
      const first = harness.jobQueue.enqueueIfMissing({
        prNumber: 1,
        headSha: "sha-1",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      const second = harness.jobQueue.enqueueIfMissing({
        prNumber: 1,
        headSha: "sha-1",
        maxAttempts: 2,
        now: "2026-12-20T00:00:01.000Z",
      });

      expect(first.created).toBe(true);
      expect(second.created).toBe(false);
      expect(second.job.id).toBe(first.job.id);
      expect(second.job.jobKey).toBe(createJobKey("pr_fix_workflow", 1, "sha-1"));

      const all = harness.db
        .prepare("SELECT COUNT(*) AS count FROM runner_jobs")
        .get() as { count: number };
      expect(all.count).toBe(1);
    } finally {
      harness.cleanup();
    }
  });

  it("keeps distinct jobs for distinct head SHAs and supersedes older pending jobs", () => {
    const harness = buildHarness();
    try {
      harness.jobQueue.enqueueIfMissing({
        prNumber: 7,
        headSha: "old-sha",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      const result = harness.jobQueue.enqueueIfMissing({
        prNumber: 7,
        headSha: "new-sha",
        maxAttempts: 2,
        now: "2026-12-20T00:01:00.000Z",
      });

      expect(result.created).toBe(true);
      const superseded = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 7, "old-sha")
      );
      expect(superseded?.status).toBe("cancelled");
      expect(superseded?.outcome).toBe("superseded_by_new_head");
      expect(result.job.status).toBe("pending");
    } finally {
      harness.cleanup();
    }
  });

  it("claims due jobs, increments attempts, and sets a lease", () => {
    const harness = buildHarness();
    try {
      harness.jobQueue.enqueueIfMissing({
        prNumber: 2,
        headSha: "sha-2",
        maxAttempts: 3,
        now: "2026-12-20T00:00:00.000Z",
      });

      const claimed = harness.jobQueue.claimNext({
        ownerId: "worker-a",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });

      expect(claimed).not.toBeNull();
      expect(claimed?.status).toBe("running");
      expect(claimed?.attempts).toBe(1);
      expect(claimed?.claimedBy).toBe("worker-a");
      expect(claimed?.leaseExpiresAt).toBe("2026-12-20T00:01:00.000Z");

      // No more due jobs.
      const second = harness.jobQueue.claimNext({
        ownerId: "worker-a",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });
      expect(second).toBeNull();
    } finally {
      harness.cleanup();
    }
  });

  it("does not claim jobs whose backoff window has not elapsed", () => {
    const harness = buildHarness();
    try {
      harness.jobQueue.enqueueIfMissing({
        prNumber: 3,
        headSha: "sha-3",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
        availableAt: "2026-12-20T00:05:00.000Z",
      });

      const tooEarly = harness.jobQueue.claimNext({
        ownerId: "worker-a",
        now: "2026-12-20T00:01:00.000Z",
        leaseMs: 60_000,
      });
      expect(tooEarly).toBeNull();

      const due = harness.jobQueue.claimNext({
        ownerId: "worker-a",
        now: "2026-12-20T00:05:00.000Z",
        leaseMs: 60_000,
      });
      expect(due?.id).toBeGreaterThan(0);
    } finally {
      harness.cleanup();
    }
  });

  it("serializes jobs for the same PR across processes", () => {
    const tmpDir = createTmpDir();
    const dbPath = path.join(tmpDir, "shared.db");
    const dbA = createDatabase(dbPath);
    const dbB = createDatabase(dbPath);
    try {
      const queueA = new RunnerJobQueue(dbA);
      const queueB = new RunnerJobQueue(dbB);

      queueA.enqueueIfMissing({
        prNumber: 4,
        headSha: "sha-a",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      const claimedByA = queueA.claimNext({
        ownerId: "instance-a",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 600_000,
      });
      expect(claimedByA?.headSha).toBe("sha-a");

      // A newer head SHA queues a second job; the running job is NOT superseded.
      queueA.enqueueIfMissing({
        prNumber: 4,
        headSha: "sha-b",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      const runningJob = queueA.findByKey(createJobKey("pr_fix_workflow", 4, "sha-a"));
      expect(runningJob?.status).toBe("running");

      // Instance B must not be able to claim the same PR while A's lease is fresh.
      const claimedByB = queueB.claimNext({
        ownerId: "instance-b",
        now: "2026-12-20T00:00:01.000Z",
        leaseMs: 600_000,
      });
      expect(claimedByB).toBeNull();

      // A different PR is claimable by B.
      queueB.enqueueIfMissing({
        prNumber: 5,
        headSha: "sha-5",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      const otherPr = queueB.claimNext({
        ownerId: "instance-b",
        now: "2026-12-20T00:00:02.000Z",
        leaseMs: 600_000,
      });
      expect(otherPr?.prNumber).toBe(5);
    } finally {
      dbA.close();
      dbB.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reschedules failed jobs with exponential backoff until the attempt cap", () => {
    const harness = buildHarness();
    try {
      harness.jobQueue.enqueueIfMissing({
        prNumber: 6,
        headSha: "sha-6",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });

      const claimed = harness.jobQueue.claimNext({
        ownerId: "w",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });
      expect(claimed?.attempts).toBe(1);

      const failed = harness.jobQueue.fail({
        id: claimed!.id,
        error: "boom",
        now: "2026-12-20T00:00:10.000Z",
        nowMs: Date.parse("2026-12-20T00:00:10.000Z"),
        backoffBaseMs: 60_000,
        backoffMaxMs: 900_000,
      });
      expect(failed?.status).toBe("pending");
      expect(failed?.availableAt).toBe("2026-12-20T00:01:10.000Z"); // +60s backoff

      const reclamed = harness.jobQueue.claimNext({
        ownerId: "w",
        now: "2026-12-20T00:01:10.000Z",
        leaseMs: 60_000,
      });
      expect(reclamed?.attempts).toBe(2);

      const exhausted = harness.jobQueue.fail({
        id: reclamed!.id,
        error: "boom again",
        now: "2026-12-20T00:01:20.000Z",
        nowMs: Date.parse("2026-12-20T00:01:20.000Z"),
        backoffBaseMs: 60_000,
        backoffMaxMs: 900_000,
      });
      expect(exhausted?.status).toBe("exhausted");
      expect(exhausted?.outcome).toBe("attempt_cap");
      expect(exhausted?.attempts).toBe(2);
    } finally {
      harness.cleanup();
    }
  });

  it("marks budget-exceeded jobs terminal without retry", () => {
    const harness = buildHarness();
    try {
      harness.jobQueue.enqueueIfMissing({
        prNumber: 8,
        headSha: "sha-8",
        maxAttempts: 5,
        now: "2026-12-20T00:00:00.000Z",
      });
      const claimed = harness.jobQueue.claimNext({
        ownerId: "w",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });
      const failed = harness.jobQueue.failBudgetExceeded({
        id: claimed!.id,
        error: "budget exceeded",
        now: "2026-12-20T00:30:00.000Z",
      });
      expect(failed?.status).toBe("failed");
      expect(failed?.outcome).toBe("budget_exceeded");
    } finally {
      harness.cleanup();
    }
  });

  it("recovers expired leases on startup and respects the attempt cap", () => {
    const harness = buildHarness();
    try {
      // Dead process left two jobs mid-flight with expired leases.
      harness.jobQueue.enqueueIfMissing({
        prNumber: 9,
        headSha: "sha-9",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      const claim = harness.jobQueue.claimNext({
        ownerId: "dead-instance",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });
      expect(claim?.attempts).toBe(1);

      // Fresh lease is untouched.
      harness.jobQueue.enqueueIfMissing({
        prNumber: 10,
        headSha: "sha-10",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      const fresh = harness.jobQueue.claimNext({
        ownerId: "live-instance",
        now: "2026-12-20T00:00:30.000Z",
        leaseMs: 600_000,
      });
      expect(fresh?.prNumber).toBe(10);

      const recovered = harness.jobQueue.recoverExpiredLeases(
        "2026-12-20T00:02:00.000Z"
      );
      expect(recovered).toBe(1);

      const job9 = harness.jobQueue.findByKey(createJobKey("pr_fix_workflow", 9, "sha-9"));
      expect(job9?.status).toBe("pending");
      expect(job9?.claimedBy).toBeNull();

      const job10 = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 10, "sha-10")
      );
      expect(job10?.status).toBe("running");
    } finally {
      harness.cleanup();
    }
  });

  it("exhausts jobs whose recovered attempts already hit the cap", () => {
    const harness = buildHarness();
    try {
      harness.jobQueue.enqueueIfMissing({
        prNumber: 11,
        headSha: "sha-11",
        maxAttempts: 1,
        now: "2026-12-20T00:00:00.000Z",
      });
      const claim = harness.jobQueue.claimNext({
        ownerId: "dead",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });
      expect(claim?.attempts).toBe(1);

      const recovered = harness.jobQueue.recoverExpiredLeases(
        "2026-12-20T00:05:00.000Z"
      );
      expect(recovered).toBe(1);
      const job = harness.jobQueue.findByKey(
        createJobKey("pr_fix_workflow", 11, "sha-11")
      );
      expect(job?.status).toBe("exhausted");
    } finally {
      harness.cleanup();
    }
  });

  it("computes capped exponential backoff", () => {
    expect(computeJobBackoffMs(1, 60_000, 900_000)).toBe(60_000);
    expect(computeJobBackoffMs(2, 60_000, 900_000)).toBe(120_000);
    expect(computeJobBackoffMs(3, 60_000, 900_000)).toBe(240_000);
    expect(computeJobBackoffMs(10, 60_000, 900_000)).toBe(900_000);
  });

  it("lists active PR numbers and per-PR jobs", () => {
    const harness = buildHarness();
    try {
      harness.jobQueue.enqueueIfMissing({
        prNumber: 12,
        headSha: "sha-12",
        maxAttempts: 2,
        now: "2026-12-20T00:00:00.000Z",
      });
      expect(harness.jobQueue.listActivePrNumbers().has(12)).toBe(true);
      expect(harness.jobQueue.listActiveByPr(12)).toHaveLength(1);

      const claimed = harness.jobQueue.claimNext({
        ownerId: "w",
        now: "2026-12-20T00:00:00.000Z",
        leaseMs: 60_000,
      });
      harness.jobQueue.complete({
        id: claimed!.id,
        outcome: "stopped_at_approval",
        now: "2026-12-20T00:00:05.000Z",
      });
      expect(harness.jobQueue.listActivePrNumbers().has(12)).toBe(false);
      const counts = harness.jobQueue.counts();
      expect(counts.succeeded).toBe(1);
      expect(counts.pending).toBe(0);
    } finally {
      harness.cleanup();
    }
  });
});