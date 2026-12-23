import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as getApprovalsApi } from "@/app/api/approvals/route";
import { closeDb, getDb } from "@/db/client";
import { OrchestrationRunsRepository } from "@/db/repositories/orchestration-runs";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { PushRecordsRepository } from "@/db/repositories/push-records";
import {
  getApprovalDecisionHistory,
  getRecentApprovalDecisions,
} from "@/lib/dashboard/data";

function seedPr(
  repo: PullRequestsRepository,
  prNumber: number,
  createdAt: string
) {
  repo.upsert({
    githubPrId: 1000 + prNumber,
    prNumber,
    owner: "org",
    repo: "repo",
    title: `PR #${prNumber} fix`,
    description: null,
    author: "dev",
    authorAvatarUrl: null,
    headBranch: `fix/pr-${prNumber}`,
    baseBranch: "main",
    headSha: `sha-${prNumber}`,
    url: `https://github.com/org/repo/pull/${prNumber}`,
    state: "open",
    createdAt,
    updatedAt: createdAt,
    syncedAt: createdAt,
  });
}

describe("Recent Decisions sorting on Approvals page and API", () => {
  let tmpDir: string;
  let dbPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-sort-"));
    dbPath = path.join(tmpDir, "test.db");
    process.env.DATABASE_PATH = dbPath;
    process.env.GITHUB_OWNER = "org";
    process.env.GITHUB_REPO = "repo";
    process.env.GITHUB_TOKEN = "test-token";
    process.env.WORKSPACES_DIR = path.join(tmpDir, "workspaces");
  });

  afterEach(() => {
    closeDb();
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("sorts globally newest-first across multiple PRs and mixed decisions by decided_at", async () => {
    const db = getDb(dbPath);
    const prRepo = new PullRequestsRepository(db);
    const runsRepo = new OrchestrationRunsRepository(db);
    const pushRepo = new PushRecordsRepository(db);

    // PRs created in reverse order of their decisions
    seedPr(prRepo, 101, "2026-12-23T01:00:00Z");
    seedPr(prRepo, 102, "2026-12-23T20:00:00Z");
    seedPr(prRepo, 103, "2026-12-23T05:00:00Z");

    // Workflow runs created in a different order than decisions
    runsRepo.createIfMissing({
      omegaRunId: "run-z-oldest-decision",
      prNumber: 101,
      status: "succeeded",
      omegaStatus: "succeeded",
      now: "2026-12-23T19:00:00Z",
    });
    runsRepo.createIfMissing({
      omegaRunId: "run-a-newest-decision",
      prNumber: 102,
      status: "failed",
      omegaStatus: "failed",
      now: "2026-12-23T02:00:00Z",
    });
    runsRepo.createIfMissing({
      omegaRunId: "run-m-middle-approved",
      prNumber: 103,
      status: "succeeded",
      omegaStatus: "succeeded",
      now: "2026-12-23T12:00:00Z",
    });
    runsRepo.createIfMissing({
      omegaRunId: "run-b-second-newest",
      prNumber: 101,
      status: "succeeded",
      omegaStatus: "succeeded",
      now: "2026-12-23T03:00:00Z",
    });

    // Insert approvals in an order that does NOT match decided_at
    pushRepo.recordApproval({
      omegaRunId: "run-m-middle-approved",
      approvalId: "appr-1",
      prNumber: 103,
      decision: "approved",
      approvedBy: "alice",
      decidedAt: "2026-12-23T10:00:00Z",
    });
    pushRepo.recordApproval({
      omegaRunId: "run-a-newest-decision",
      approvalId: "appr-2",
      prNumber: 102,
      decision: "rejected",
      approvedBy: "bob",
      reason: "Needs more tests",
      // 10:00:00.500Z is 500ms newer than 10:00:00Z
      decidedAt: "2026-12-23T10:00:00.500Z",
    });
    pushRepo.recordApproval({
      omegaRunId: "run-z-oldest-decision",
      approvalId: "appr-3",
      prNumber: 101,
      decision: "approved",
      approvedBy: "carol",
      // 15:00:00+05:30 == 09:30:00Z (older than 10:00:00Z)
      decidedAt: "2026-12-23T15:00:00+05:30",
    });
    pushRepo.recordApproval({
      omegaRunId: "run-b-second-newest",
      approvalId: "appr-4",
      prNumber: 101,
      decision: "approved",
      approvedBy: "dave",
      // Inserted last (highest id), but second newest timestamp
      decidedAt: "2026-12-23T10:00:00.250Z",
    });

    const expectedRunOrder = [
      "run-a-newest-decision",   // 10:00:00.500Z (rejected, PR #102)
      "run-b-second-newest",     // 10:00:00.250Z (approved, PR #101)
      "run-m-middle-approved",   // 10:00:00Z     (approved, PR #103)
      "run-z-oldest-decision",   // 09:30:00Z     (approved, PR #101)
    ];

    const history = getApprovalDecisionHistory(25, db);
    expect(history.map((item) => item.approval.omegaRunId)).toEqual(expectedRunOrder);

    const recent = getRecentApprovalDecisions(25, db);
    expect(recent.map((item) => item.approval.omegaRunId)).toEqual(expectedRunOrder);

    const apiResponse = await getApprovalsApi();
    expect(apiResponse.status).toBe(200);
    const body = (await apiResponse.json()) as {
      recentDecisions: Array<{ approval: { omegaRunId: string } }>;
    };
    expect(body.recentDecisions.map((item) => item.approval.omegaRunId)).toEqual(
      expectedRunOrder
    );
  });

  it("places null, empty, and invalid timestamps below valid timestamps", () => {
    // Use an in-memory DB where decided_at is nullable to also cover legacy/null rows
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE pull_requests (
        pr_number INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        url TEXT NOT NULL
      );
      CREATE TABLE orchestration_runs (
        omega_run_id TEXT PRIMARY KEY,
        status TEXT NOT NULL
      );
      CREATE TABLE verification_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_number INTEGER NOT NULL,
        workspace_id TEXT NOT NULL,
        overall_status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE push_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        approval_record_id INTEGER,
        status TEXT NOT NULL,
        pushed_commit_sha TEXT,
        error_message TEXT,
        autonomous INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE push_approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        omega_run_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        workspace_id TEXT,
        head_branch TEXT,
        base_branch TEXT,
        head_sha TEXT,
        decision TEXT NOT NULL,
        approved_by TEXT,
        reason TEXT,
        decided_at TEXT
      );
    `);

    const insert = db.prepare(`
      INSERT INTO push_approvals (omega_run_id, approval_id, pr_number, decision, decided_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    insert.run("run-valid-older", "a1", 1, "approved", "2026-12-23T08:00:00Z");
    insert.run("run-null", "a2", 2, "rejected", null);
    insert.run("run-empty", "a3", 3, "approved", "");
    insert.run("run-invalid", "a4", 4, "rejected", "not-a-timestamp");
    insert.run("run-valid-newer", "a5", 5, "rejected", "2026-12-23T09:00:00Z");

    const history = getApprovalDecisionHistory(25, db);
    expect(history.slice(0, 2).map((h) => h.approval.omegaRunId)).toEqual([
      "run-valid-newer",
      "run-valid-older",
    ]);
    expect(
      history.slice(2).map((h) => h.approval.omegaRunId).sort()
    ).toEqual(["run-empty", "run-invalid", "run-null"]);
    expect(history.find((h) => h.approval.omegaRunId === "run-null")?.approval.decidedAt).toBe("");

    const recent = getRecentApprovalDecisions(25, db);
    expect(recent.slice(0, 2).map((r) => r.approval.omegaRunId)).toEqual([
      "run-valid-newer",
      "run-valid-older",
    ]);
    expect(
      recent.slice(2).map((r) => r.approval.omegaRunId).sort()
    ).toEqual(["run-empty", "run-invalid", "run-null"]);

    db.close();
  });
});
