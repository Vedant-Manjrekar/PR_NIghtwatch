import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase } from "../src/db/client";
import { OrchestrationRunsRepository } from "../src/db/repositories/orchestration-runs";
import { PushRecordsRepository } from "../src/db/repositories/push-records";
import { resumePrNightwatchWorkflow, runPrNightwatchWorkflow } from "../omega/run";

const PR = 11;
const HEAD_SHA = "sha-approval-safety";
const WORKSPACE_ID = "pr-11-f0-ws";

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function createFetchMock(calledPaths: string[]) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    calledPaths.push(url.pathname);

    if (url.pathname === "/api/agents/pr-monitor/run") {
      return json({
        status: "completed",
        pullRequests: [
          {
            prNumber: PR,
            headBranch: "fix/approval-safety",
            baseBranch: "main",
            headSha: HEAD_SHA,
            overallStatus: "failing",
          },
        ],
      });
    }
    if (url.pathname === "/api/agents/failure-investigator/run") {
      return json({
        status: "completed",
        prNumber: PR,
        investigation: {
          ciStatus: "failing",
          rootCause: "Approval safety regression",
          findings: [{ title: "Approval safety regression", file: "src/a.ts" }],
          suggestedFixSummary: "Fix approval safety",
        },
      });
    }
    if (url.pathname === "/api/agents/coding-worker/run") {
      return json({
        status: "completed",
        prNumber: PR,
        findingIndex: 0,
        workspaceId: WORKSPACE_ID,
        originalHeadSha: HEAD_SHA,
        modifiedFiles: ["src/a.ts"],
        changesReadyForReview: true,
      });
    }
    if (url.pathname === "/api/agents/verification/run") {
      return json({
        status: "completed",
        overallStatus: "passed",
        prNumber: PR,
        workspaceId: WORKSPACE_ID,
        originalHeadSha: HEAD_SHA,
        modifiedFiles: ["src/a.ts"],
      });
    }
    if (url.pathname === "/api/agents/quality-gate/run") {
      return json({
        status: "completed",
        gateStatus: "passed",
        passed: true,
        prNumber: PR,
        headSha: HEAD_SHA,
      });
    }
    if (url.pathname === "/api/agents/github-push/run") {
      return json({ status: "completed", pushedCommitSha: "sha-should-never-happen" });
    }
    return json({ error: "Not found" }, 404);
  });
}

let tmpDir: string;
let runStorePath: string;
let db: Database.Database;
let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  originalEnv = { ...process.env };
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-recovery-approval-"));
  runStorePath = path.join(tmpDir, "workflow-runs.json");
  db = createDatabase(path.join(tmpDir, "recovery.db"));
  process.env.OMEGA_HOME = path.join(tmpDir, ".omega-home");
  process.env.DATABASE_PATH = ":memory:";
});

afterEach(() => {
  process.env = originalEnv;
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("manual resume safety after a crash", () => {
  it("refuses an approved resume when the authoritative branch moved", async () => {
    const calledPaths: string[] = [];
    const fetchImpl = createFetchMock(calledPaths);
    const paused = await runPrNightwatchWorkflow({
      prNumber: PR,
      baseUrl: "http://localhost:3000",
      fetchImpl,
      runStorePath,
      db,
      scheduleHeartbeat: false,
    });
    expect(paused.status).toBe("waiting");

    const remoteHeadReader = vi.fn(async () => "sha-someone-else");
    await expect(
      resumePrNightwatchWorkflow({
        runId: paused.runId,
        approved: true,
        approvedBy: "human",
        reason: "Approved before branch moved",
        baseUrl: "http://localhost:3000",
        fetchImpl,
        runStorePath,
        db,
        scheduleHeartbeat: false,
        remoteHeadReader,
      })
    ).rejects.toThrow(/Remote branch .* moved/);

    expect(remoteHeadReader).toHaveBeenCalledWith(
      expect.objectContaining({
        prNumber: PR,
        workspaceId: WORKSPACE_ID,
        originalHeadSha: HEAD_SHA,
      })
    );
    expect(calledPaths).not.toContain("/api/agents/github-push/run");
    expect(new OrchestrationRunsRepository(db).findByOmegaRunId(paused.runId)?.status).toBe(
      "waiting_approval"
    );
    expect(
      new PushRecordsRepository(db).findApprovalByRunAndId(
        paused.runId,
        "github-push-approval"
      )
    ).toBeNull();
  });
});
