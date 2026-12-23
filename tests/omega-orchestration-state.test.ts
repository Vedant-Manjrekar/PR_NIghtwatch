import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase } from "../src/db/client";
import { OrchestrationRunsRepository } from "../src/db/repositories/orchestration-runs";
import {
  resumePrNightwatchWorkflow,
  runPrNightwatchWorkflow,
} from "../omega/run";

const PR_NUMBER = 7;
const WORKSPACE_ID = "pr-7-f0-state-ws";
const HEAD_SHA = "sha-state";
const PUSHED_SHA = "sha-pushed-state";

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function createFetchFixture() {
  const calledPaths: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    calledPaths.push(url.pathname);

    if (url.pathname === "/api/agents/pr-monitor/run") {
      return jsonResponse({
        agent: "pr-monitor",
        status: "completed",
        pullRequests: [
          {
            prNumber: PR_NUMBER,
            headBranch: "fix/state-tracking",
            baseBranch: "main",
            headSha: HEAD_SHA,
            overallStatus: "failing",
          },
        ],
      });
    }
    if (url.pathname === "/api/agents/failure-investigator/run") {
      return jsonResponse({
        agent: "failure-investigator",
        status: "completed",
        prNumber: PR_NUMBER,
        investigation: {
          ciStatus: "failing",
          rootCause: "State bug",
          findings: [{ title: "State bug", file: "src/state.ts" }],
          suggestedFixSummary: "Track state",
        },
      });
    }
    if (url.pathname === "/api/agents/coding-worker/run") {
      return jsonResponse({
        agent: "coding-worker",
        status: "completed",
        prNumber: PR_NUMBER,
        workspaceId: WORKSPACE_ID,
        originalHeadSha: HEAD_SHA,
      });
    }
    if (url.pathname === "/api/agents/verification/run") {
      return jsonResponse({
        agent: "verification",
        overallStatus: "passed",
        prNumber: PR_NUMBER,
        workspaceId: WORKSPACE_ID,
        originalHeadSha: HEAD_SHA,
      });
    }
    if (url.pathname === "/api/agents/quality-gate/run") {
      return jsonResponse({
        agent: "sonarqube-gate",
        status: "completed",
        gateStatus: "passed",
        passed: true,
        reason: "Passed",
        prNumber: PR_NUMBER,
        headSha: HEAD_SHA,
      });
    }
    if (url.pathname === "/api/agents/github-push/run") {
      return jsonResponse({
        agent: "github-push",
        status: "completed",
        prNumber: PR_NUMBER,
        workspaceId: WORKSPACE_ID,
        headBranch: "fix/state-tracking",
        baseBranch: "main",
        originalHeadSha: HEAD_SHA,
        pushedCommitSha: PUSHED_SHA,
        executionRecordId: 77,
        autonomous: false,
      });
    }
    return jsonResponse({ error: "Not found" }, 404);
  });
  return { calledPaths, fetchImpl };
}

describe("Omega orchestration run-state index", () => {
  let tmpDir: string;
  let runStorePath: string;
  let db: Database.Database;
  let repo: OrchestrationRunsRepository;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-state-"));
    runStorePath = path.join(tmpDir, "workflow-runs.json");
    db = createDatabase(path.join(tmpDir, "state.db"));
    repo = new OrchestrationRunsRepository(db);
    process.env.OMEGA_HOME = path.join(tmpDir, ".omega-home");
  });

  afterEach(() => {
    db.close();
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("records waiting_approval, stage summaries, and approval request for an initial run", async () => {
    const { fetchImpl } = createFetchFixture();

    const result = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      findingIndex: 0,
      fetchImpl,
      runStorePath,
      db,
    });

    expect(result.status).toBe("waiting");
    const run = repo.findByOmegaRunId(result.runId);
    expect(run).toMatchObject({
      status: "waiting_approval",
      omegaStatus: "waiting",
      currentStage: "push_approval",
      approvalId: "github-push-approval",
      prNumber: PR_NUMBER,
      findingIndex: 0,
    });
    expect(run?.completedAt).toBeNull();

    const events = repo.listEvents(result.runId);
    const types = events.map((event) => event.eventType);
    expect(types).toContain("workflow_started");
    expect(types).toContain("stage_completed");
    expect(types).toContain("approval_requested");
    expect(types.at(-1)).toBe("approval_requested");
    expect(
      events.find((event) => event.eventType === "approval_requested")?.metadata
    ).toMatchObject({ nodeId: "push_approval", approvalId: "github-push-approval" });
    expect(JSON.stringify(events)).not.toContain(WORKSPACE_ID);
  });

  it("records approved resume, push completion, and terminal success", async () => {
    const { calledPaths, fetchImpl } = createFetchFixture();
    const paused = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db,
    });

    const resumed = await resumePrNightwatchWorkflow({
      runId: paused.runId,
      approved: true,
      approvedBy: "operator",
      reason: "verified",
      fetchImpl,
      runStorePath,
      db,
    });

    expect(resumed.status).toBe("succeeded");
    expect(calledPaths.filter((item) => item === "/api/agents/github-push/run")).toHaveLength(1);
    // Omega mints a continuation run id on resume; the index keeps the original run id.
    const run = repo.findByOmegaRunId(paused.runId);
    expect(run).toMatchObject({
      status: "succeeded",
      omegaStatus: "succeeded",
      approvalDecision: "approved",
    });
    expect(run?.completedAt).not.toBeNull();

    const events = repo.listEvents(paused.runId);
    const types = events.map((event) => event.eventType);
    expect(types).toContain("approval_granted");
    expect(types).toContain("workflow_resumed");
    expect(types).toContain("push_completed");
    expect(types.at(-1)).toBe("workflow_completed");
    expect(
      events.find((event) => event.eventType === "push_completed")?.metadata
        ?.pushedCommitSha
    ).toBe(PUSHED_SHA);
    expect(
      events.find((event) => event.eventType === "workflow_completed")?.metadata
        ?.resultRunId
    ).toBe(resumed.runId);
  });

  it("records rejected resume without pushing", async () => {
    const { calledPaths, fetchImpl } = createFetchFixture();
    const paused = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db,
    });

    const rejected = await resumePrNightwatchWorkflow({
      runId: paused.runId,
      approved: false,
      approvedBy: "operator",
      reason: "hold",
      fetchImpl,
      runStorePath,
      db,
    });

    expect(rejected.status).toBe("failed");
    expect(calledPaths).not.toContain("/api/agents/github-push/run");
    const run = repo.findByOmegaRunId(paused.runId);
    expect(run).toMatchObject({
      status: "failed",
      omegaStatus: "failed",
      approvalDecision: "rejected",
    });
    const types = repo.listEvents(paused.runId).map((event) => event.eventType);
    expect(types).toContain("approval_rejected");
    expect(types).toContain("workflow_resumed");
    expect(types).toContain("workflow_failed");
    expect(types).not.toContain("push_completed");
  });

  it("records failed initial runs without copying workflow outputs", async () => {
    const longError = "x".repeat(5000);
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/api/agents/pr-monitor/run") {
        return jsonResponse({ agent: "pr-monitor", status: "completed" });
      }
      return jsonResponse(
        { error: { code: "AI_PROVIDER_NOT_CONFIGURED", message: longError } },
        503
      );
    });

    const result = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db,
    });

    expect(result.status).toBe("failed");
    const run = repo.findByOmegaRunId(result.runId);
    expect(run?.status).toBe("failed");
    if (run?.lastErrorMessage) {
      expect(run.lastErrorMessage.length).toBeLessThanOrEqual(2048);
    }
    expect(repo.listEvents(result.runId).map((event) => event.eventType)).toContain(
      "workflow_failed"
    );
    const metadata = db
      .prepare(
        "SELECT metadata_json FROM orchestration_run_events WHERE omega_run_id = ?"
      )
      .all(result.runId) as Array<{ metadata_json: string | null }>;
    expect(metadata.every((row) => (row.metadata_json?.length ?? 0) <= 4096)).toBe(true);
  });

  it("records terminal success when no approval stage is reached", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/api/agents/pr-monitor/run") {
        return jsonResponse({
          agent: "pr-monitor",
          status: "completed",
          pullRequests: [{ prNumber: PR_NUMBER, headSha: HEAD_SHA, overallStatus: "failing" }],
        });
      }
      return jsonResponse({
        agent: "failure-investigator",
        status: "completed",
        prNumber: PR_NUMBER,
        investigation: { ciStatus: "failing", findings: [] },
      });
    });

    const result = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db,
    });

    expect(result.status).toBe("succeeded");
    expect(repo.findByOmegaRunId(result.runId)?.status).toBe("succeeded");
    const types = repo.listEvents(result.runId).map((event) => event.eventType);
    expect(types).not.toContain("approval_requested");
    expect(types.at(-1)).toBe("workflow_completed");
  });

  it("does not fail Omega execution when index writes fail", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const brokenDb = {
      prepare() {
        throw new Error("database unavailable");
      },
    } as unknown as Database.Database;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/api/agents/pr-monitor/run") {
        return jsonResponse({
          agent: "pr-monitor",
          status: "completed",
          pullRequests: [{ prNumber: PR_NUMBER, headSha: HEAD_SHA, overallStatus: "failing" }],
        });
      }
      return jsonResponse({
        agent: "failure-investigator",
        status: "completed",
        prNumber: PR_NUMBER,
        investigation: { ciStatus: "failing", findings: [] },
      });
    });

    const result = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db: brokenDb,
    });

    expect(result.status).toBe("succeeded");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("[orchestration-index] failed to")
    );
    warn.mockRestore();
  });

  it("resumes an existing Omega run that has no SQLite index entry", async () => {
    const { fetchImpl } = createFetchFixture();
    const paused = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
    });
    expect(repo.findByOmegaRunId(paused.runId)).toBeNull();

    const resumed = await resumePrNightwatchWorkflow({
      runId: paused.runId,
      approved: true,
      fetchImpl,
      runStorePath,
      db,
    });

    expect(resumed.status).toBe("succeeded");
    const run = repo.findByOmegaRunId(paused.runId);
    expect(run).toMatchObject({
      status: "succeeded",
      approvalDecision: "approved",
      prNumber: PR_NUMBER,
    });
    expect(repo.listEvents(paused.runId).map((event) => event.eventType)).toContain(
      "workflow_resumed"
    );
  });
});
