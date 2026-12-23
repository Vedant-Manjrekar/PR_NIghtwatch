import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildHarness,
  seedFailingPr,
  seedPendingPushIntent,
  seedPushApproval,
  seedWaitingApprovalRun,
} from "./runner-test-utils";
import { WorkspaceGarbageCollector } from "../src/lib/runner/workspace-gc";

const TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function makeWorkspace(workspacesDir: string, name: string): string {
  const dir = path.join(workspacesDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ageDirectory(dir: string, ageMs: number, nowMs: number): void {
  const past = new Date(nowMs - ageMs);
  fs.utimesSync(dir, past, past);
}

describe("WorkspaceGarbageCollector", () => {
  it("deletes workspaces older than the TTL and keeps young ones", () => {
    const harness = buildHarness();
    try {
      const workspacesDir = harness.config.workspacesDir;
      fs.mkdirSync(workspacesDir, { recursive: true });
      const nowMs = harness.clock.nowMs();

      const old = makeWorkspace(workspacesDir, "pr-1-f0-2026-01-01T00-00-00-000Z-aaa");
      const young = makeWorkspace(workspacesDir, "pr-2-f0-2026-12-19T00-00-00-000Z-bbb");
      ageDirectory(old, TTL_MS + 60_000, nowMs);
      ageDirectory(young, 60_000, nowMs);

      const deleted: string[] = [];
      const gc = new WorkspaceGarbageCollector({
        workspacesDir,
        ttlMs: TTL_MS,
        maxWorkspaces: 20,
        enabled: true,
        db: harness.db,
        clock: harness.clock,
        removeDir: (dir) => deleted.push(path.basename(dir)),
      });

      const result = gc.run();
      expect(result.ran).toBe(true);
      expect(result.deleted).toEqual(["pr-1-f0-2026-01-01T00-00-00-000Z-aaa"]);
      expect(result.candidates).toContain(
        "pr-1-f0-2026-01-01T00-00-00-000Z-aaa"
      );
      expect(result.candidates).not.toContain(
        "pr-2-f0-2026-12-19T00-00-00-000Z-bbb"
      );
      expect(fs.existsSync(old)).toBe(true); // removeDir is a seam; dir untouched
      expect(fs.existsSync(young)).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  it("applies the count cap by keeping the newest workspaces", () => {
    const harness = buildHarness();
    try {
      const workspacesDir = harness.config.workspacesDir;
      fs.mkdirSync(workspacesDir, { recursive: true });
      const nowMs = harness.clock.nowMs();

      // All four are YOUNGER than the TTL; only the count cap applies.
      const oldest = makeWorkspace(workspacesDir, "pr-1-f0-a-aaa");
      const second = makeWorkspace(workspacesDir, "pr-2-f0-b-bbb");
      const third = makeWorkspace(workspacesDir, "pr-3-f0-c-ccc");
      const newest = makeWorkspace(workspacesDir, "pr-4-f0-d-ddd");
      ageDirectory(oldest, 400_000, nowMs);
      ageDirectory(second, 300_000, nowMs);
      ageDirectory(third, 200_000, nowMs);
      ageDirectory(newest, 100_000, nowMs);

      const deleted: string[] = [];
      const gc = new WorkspaceGarbageCollector({
        workspacesDir,
        ttlMs: TTL_MS,
        maxWorkspaces: 2,
        enabled: true,
        db: harness.db,
        clock: harness.clock,
        removeDir: (dir) => deleted.push(path.basename(dir)),
      });

      const result = gc.run();
      // None are TTL-eligible (all younger than the TTL); only the cap acts.
      expect(result.candidates).toEqual([]);
      expect(result.keptByCap.sort()).toEqual([
        "pr-3-f0-c-ccc",
        "pr-4-f0-d-ddd",
      ]);
      expect(result.deleted.sort()).toEqual(["pr-1-f0-a-aaa", "pr-2-f0-b-bbb"]);
      expect(deleted.sort()).toEqual(["pr-1-f0-a-aaa", "pr-2-f0-b-bbb"]);
    } finally {
      harness.cleanup();
    }
  });

  it("never deletes workspaces referenced by active jobs, intents, approvals, or runs", () => {
    const harness = buildHarness();
    try {
      const workspacesDir = harness.config.workspacesDir;
      fs.mkdirSync(workspacesDir, { recursive: true });
      const nowMs = harness.clock.nowMs();

      // Referenced by a pending runner job.
      const jobWs = makeWorkspace(workspacesDir, "pr-60-f0-job-aaa");
      ageDirectory(jobWs, TTL_MS + 60_000, nowMs);
      harness.jobQueue.enqueueIfMissing({
        prNumber: 60,
        headSha: "sha-60",
        maxAttempts: 2,
        now: harness.clock.now(),
      });
      harness.db
        .prepare("UPDATE runner_jobs SET workspace_id = ? WHERE pr_number = 60")
        .run("pr-60-f0-job-aaa");

      // Referenced by a pending push intent.
      const intentWs = makeWorkspace(workspacesDir, "pr-61-f0-intent-bbb");
      ageDirectory(intentWs, TTL_MS + 60_000, nowMs);
      seedFailingPr(harness.db, 61, "sha-61");
      seedPendingPushIntent(harness.db, 61, "pr-61-f0-intent-bbb", "sha-61");

      // Referenced by a push approval.
      const approvalWs = makeWorkspace(workspacesDir, "pr-62-f0-approval-ccc");
      ageDirectory(approvalWs, TTL_MS + 60_000, nowMs);
      seedFailingPr(harness.db, 62, "sha-62");
      seedPushApproval(harness.db, "run-62", "github-push-approval", 62, "pr-62-f0-approval-ccc");

      // Referenced by an active (waiting_approval) orchestration run via PR number.
      const runWs = makeWorkspace(workspacesDir, "pr-63-f0-run-ddd");
      ageDirectory(runWs, TTL_MS + 60_000, nowMs);
      seedFailingPr(harness.db, 63, "sha-63");
      seedWaitingApprovalRun(harness.db, 63, "run-63", harness.clock);

      // Unreferenced and old → deletable.
      const orphan = makeWorkspace(workspacesDir, "pr-64-f0-orphan-eee");
      ageDirectory(orphan, TTL_MS + 60_000, nowMs);

      // Not a workspace directory at all → never touched.
      const unrelated = makeWorkspace(workspacesDir, "some-random-dir");
      ageDirectory(unrelated, TTL_MS + 60_000, nowMs);

      const deleted: string[] = [];
      const gc = new WorkspaceGarbageCollector({
        workspacesDir,
        ttlMs: TTL_MS,
        maxWorkspaces: 50,
        enabled: true,
        db: harness.db,
        clock: harness.clock,
        removeDir: (dir) => deleted.push(path.basename(dir)),
      });

      const result = gc.run();
      expect(result.deleted).toEqual(["pr-64-f0-orphan-eee"]);
      expect(result.protectedWorkspaces.sort()).toEqual([
        "pr-60-f0-job-aaa",
        "pr-61-f0-intent-bbb",
        "pr-62-f0-approval-ccc",
        "pr-63-f0-run-ddd",
      ]);
      expect(deleted).toEqual(["pr-64-f0-orphan-eee"]);
      expect(fs.existsSync(unrelated)).toBe(true);
      expect(fs.existsSync(jobWs)).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  it("does nothing when disabled and collects deletion errors", () => {
    const harness = buildHarness();
    try {
      const workspacesDir = harness.config.workspacesDir;
      fs.mkdirSync(workspacesDir, { recursive: true });
      const nowMs = harness.clock.nowMs();
      const old = makeWorkspace(workspacesDir, "pr-70-f0-old-aaa");
      ageDirectory(old, TTL_MS + 60_000, nowMs);

      const disabled = new WorkspaceGarbageCollector({
        workspacesDir,
        ttlMs: TTL_MS,
        maxWorkspaces: 20,
        enabled: false,
        db: harness.db,
        clock: harness.clock,
      });
      const disabledResult = disabled.run();
      expect(disabledResult.ran).toBe(false);
      expect(disabledResult.deleted).toEqual([]);

      const throwing = new WorkspaceGarbageCollector({
        workspacesDir,
        ttlMs: TTL_MS,
        maxWorkspaces: 20,
        enabled: true,
        db: harness.db,
        clock: harness.clock,
        removeDir: () => {
          throw new Error("permission denied");
        },
      });
      const throwResult = throwing.run();
      expect(throwResult.deleted).toEqual([]);
      expect(throwResult.errors).toHaveLength(1);
      expect(throwResult.errors[0]).toContain("permission denied");
    } finally {
      harness.cleanup();
    }
  });

  it("runs as part of a poll cycle and actually deletes on disk", async () => {
    const harness = buildHarness();
    try {
      const workspacesDir = harness.config.workspacesDir;
      fs.mkdirSync(workspacesDir, { recursive: true });
      const nowMs = harness.clock.nowMs();
      const old = makeWorkspace(workspacesDir, "pr-80-f0-old-aaa");
      fs.writeFileSync(path.join(old, "artifact.txt"), "stale");
      ageDirectory(old, TTL_MS + 60_000, nowMs);

      // Collector bound to the harness db/logger; the runner under test
      // shares the same database file so cycle-time GC sees identical state.
      const gc = new WorkspaceGarbageCollector({
        workspacesDir,
        ttlMs: TTL_MS,
        maxWorkspaces: 20,
        enabled: true,
        db: harness.db,
        clock: harness.clock,
        logger: harness.logger,
      });
      const harnessWithGc = buildHarness({
        dbPath: harness.dbPath,
        workspaceGc: gc,
      });
      try {
        await harnessWithGc.runner.runCycle();
        const events = harness.sink.records().map((record) => record.event);
        expect(events).toContain("runner.workspace_gc");
        expect(fs.existsSync(old)).toBe(false);
      } finally {
        harnessWithGc.cleanup();
      }
    } finally {
      harness.cleanup();
    }
  });
});