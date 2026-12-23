import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { buildHarness, seedFailingPr } from "./runner-test-utils";
import { createJobKey } from "../src/lib/runner/job-queue";
import { DiskGuard } from "../src/lib/runner/disk-guard";

const GB = 1024 * 1024 * 1024;

describe("DiskGuard", () => {
  it("passes when free space and WAL are within limits", async () => {
    const harness = buildHarness();
    try {
      const guard = new DiskGuard({
        dbPath: harness.dbPath,
        workspacesDir: harness.config.workspacesDir,
        minFreeBytes: 250 * 1024 * 1024,
        walMaxBytes: 64 * 1024 * 1024,
        db: harness.db,
        clock: harness.clock,
        statFreeBytes: async () => 10 * GB,
        walSizeBytes: () => 1024,
        checkpoint: () => undefined,
      });
      const snapshot = await guard.check();
      expect(snapshot.ok).toBe(true);
      expect(snapshot.reasons).toEqual([]);
      expect(snapshot.walCheckpointAttempted).toBe(true);
      expect(guard.lastSnapshot()).toEqual(snapshot);
    } finally {
      harness.cleanup();
    }
  });

  it("fails closed on insufficient free disk space", async () => {
    const harness = buildHarness();
    try {
      const guard = new DiskGuard({
        dbPath: harness.dbPath,
        workspacesDir: harness.config.workspacesDir,
        minFreeBytes: 250 * 1024 * 1024,
        walMaxBytes: 64 * 1024 * 1024,
        db: harness.db,
        clock: harness.clock,
        statFreeBytes: async () => 10 * 1024 * 1024, // 10MB
        walSizeBytes: () => 0,
        checkpoint: () => undefined,
      });
      const snapshot = await guard.check();
      expect(snapshot.ok).toBe(false);
      expect(snapshot.reasons.join(" ")).toContain("insufficient_disk_space");
    } finally {
      harness.cleanup();
    }
  });

  it("fails closed on an oversized WAL even after checkpointing", async () => {
    const harness = buildHarness();
    try {
      let checkpointCalls = 0;
      const guard = new DiskGuard({
        dbPath: harness.dbPath,
        workspacesDir: harness.config.workspacesDir,
        minFreeBytes: 1,
        walMaxBytes: 64 * 1024 * 1024,
        db: harness.db,
        clock: harness.clock,
        statFreeBytes: async () => 10 * GB,
        walSizeBytes: () => 100 * 1024 * 1024, // 100MB WAL
        checkpoint: () => {
          checkpointCalls += 1;
        },
      });
      const snapshot = await guard.check();
      expect(snapshot.ok).toBe(false);
      expect(snapshot.reasons.join(" ")).toContain("wal_too_large");
      expect(checkpointCalls).toBe(1);
    } finally {
      harness.cleanup();
    }
  });

  it("fails closed when the free-space check itself errors", async () => {
    const harness = buildHarness();
    try {
      const guard = new DiskGuard({
        dbPath: harness.dbPath,
        workspacesDir: harness.config.workspacesDir,
        minFreeBytes: 1,
        walMaxBytes: 64 * 1024 * 1024,
        db: harness.db,
        clock: harness.clock,
        statFreeBytes: async () => {
          throw new Error("statfs unavailable");
        },
        walSizeBytes: () => 0,
        checkpoint: () => undefined,
      });
      const snapshot = await guard.check();
      expect(snapshot.ok).toBe(false);
      expect(snapshot.reasons.join(" ")).toContain("free_space_check_failed");
    } finally {
      harness.cleanup();
    }
  });

  it("skips WAL checks for in-memory databases", async () => {
    const harness = buildHarness();
    try {
      const guard = new DiskGuard({
        dbPath: ":memory:",
        workspacesDir: harness.config.workspacesDir,
        minFreeBytes: 1,
        walMaxBytes: 1,
        clock: harness.clock,
        statFreeBytes: async () => 10 * GB,
        walSizeBytes: () => {
          throw new Error("should not be called for :memory:");
        },
      });
      const snapshot = await guard.check();
      expect(snapshot.ok).toBe(true);
      expect(snapshot.walBytes).toBeNull();
    } finally {
      harness.cleanup();
    }
  });

  it("works against the real filesystem statfs", async () => {
    const harness = buildHarness();
    try {
      const guard = new DiskGuard({
        dbPath: harness.dbPath,
        workspacesDir: harness.config.workspacesDir,
        minFreeBytes: 1, // anything non-zero passes on a dev machine
        walMaxBytes: 64 * 1024 * 1024,
        db: harness.db,
        clock: harness.clock,
      });
      const snapshot = await guard.check();
      expect(snapshot.freeBytes).toBeGreaterThan(0);
      expect(typeof snapshot.freeBytes).toBe("number");
    } finally {
      harness.cleanup();
    }
  });

  it("blocks the poll cycle while the guard is failing (fail-closed)", async () => {
    const harness = buildHarness();
    const guard = new DiskGuard({
      dbPath: harness.dbPath,
      workspacesDir: harness.config.workspacesDir,
      minFreeBytes: 250 * 1024 * 1024,
      walMaxBytes: 64 * 1024 * 1024,
      db: harness.db,
      clock: harness.clock,
      statFreeBytes: async () => 5 * 1024 * 1024,
      walSizeBytes: () => 0,
      checkpoint: () => undefined,
    });
    const blockedHarness = buildHarness({ diskGuard: guard });
    try {
      seedFailingPr(blockedHarness.db, 90, "sha-90");
      const summary = await blockedHarness.runner.runCycle();
      expect(summary.blockedReason).toBe("disk_guard");
      expect(summary.synced).toBe(false);
      expect(summary.enqueued).toBe(0);
      expect(blockedHarness.syncCalls).toBe(0);
      expect(blockedHarness.workflowCalls).toHaveLength(0);
      const counts = blockedHarness.jobQueue.counts();
      expect(counts.pending + counts.running).toBe(0);
      const snapshot = blockedHarness.runner.healthSnapshot();
      expect(snapshot.diskGuard.ok).toBe(false);
      expect(snapshot.lastError?.phase).toBe("disk_guard");

      // Once the disk recovers, the cycle proceeds.
      const recovered = new DiskGuard({
        dbPath: ":memory:",
        workspacesDir: harness.config.workspacesDir,
        minFreeBytes: 1,
        walMaxBytes: 64 * 1024 * 1024,
        clock: harness.clock,
        statFreeBytes: async () => 10 * 1024 * 1024 * 1024,
      });
      const harness2 = buildHarness({ diskGuard: recovered });
      try {
        seedFailingPr(harness2.db, 91, "sha-91");
        const second = await harness2.runner.runCycle();
        expect(second.blockedReason).toBeNull();
        expect(second.enqueued).toBe(1);
        await harness2.runner.drainWorkers(5_000);
        const job = harness2.jobQueue.findByKey(
          createJobKey("pr_fix_workflow", 91, "sha-91")
        );
        expect(job?.outcome).toBe("stopped_at_approval");
      } finally {
        harness2.cleanup();
      }
    } finally {
      blockedHarness.cleanup();
      harness.cleanup();
    }
  });
});