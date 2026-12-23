import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as runPrMonitorRoute } from "@/app/api/agents/pr-monitor/run/route";
import { closeDb, getDb } from "@/db/client";
import { runPrMonitorAgent } from "@/lib/agents/pr-monitor";
import { extractWorkflowApprovalBinding } from "@/lib/agents/github-push/approval-binding";
import { ConflictError } from "@/lib/errors";

interface MockPrSpec {
  number: number;
  title: string;
  headSha: string;
  checks: Array<{
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
  }>;
}

function buildMockGitHubFetch(specs: MockPrSpec[], options: { failSync?: boolean; delayMs?: number } = {}) {
  return vi.fn<typeof fetch>(async (input) => {
    if (options.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }

    const url = typeof input === "string" ? input : input.toString();

    if (options.failSync) {
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60),
        },
      });
    }

    if (url.includes("/pulls?state=open")) {
      return new Response(
        JSON.stringify(
          specs.map((pr) => ({
            id: 2000 + pr.number,
            number: pr.number,
            state: "open",
            title: pr.title,
            body: `Description for #${pr.number}`,
            html_url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${pr.number}`,
            user: { login: "Vedant-Manjrekar" },
            head: { ref: `feat/pr-${pr.number}`, sha: pr.headSha },
            base: { ref: "main", sha: "base-sha" },
            created_at: "2026-12-10T10:00:00Z",
            updated_at: "2026-12-19T08:00:00Z",
          }))
        ),
        { status: 200 }
      );
    }

    for (const pr of specs) {
      if (url.includes(`/commits/${pr.headSha}/check-runs`)) {
        return new Response(
          JSON.stringify({
            total_count: pr.checks.length,
            check_runs: pr.checks.map((c) => ({
              id: c.id,
              name: c.name,
              head_sha: pr.headSha,
              status: c.status,
              conclusion: c.conclusion,
              details_url: `https://github.com/run/${c.id}`,
              started_at: "2026-12-19T08:01:00Z",
              completed_at: c.status === "completed" ? "2026-12-19T08:02:00Z" : null,
              app: { name: "GitHub Actions" },
            })),
          }),
          { status: 200 }
        );
      }

      if (url.includes(`/actions/runs?head_sha=${pr.headSha}`)) {
        return new Response(
          JSON.stringify({ total_count: 0, workflow_runs: [] }),
          { status: 200 }
        );
      }
    }

    return new Response(JSON.stringify({ message: `Unhandled URL ${url}` }), {
      status: 404,
    });
  });
}

describe("PR Monitor Agent", () => {
  let tmpDir: string;
  let dbPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-monitor-"));
    dbPath = path.join(tmpDir, "monitor-test.db");

    process.env.DATABASE_PATH = dbPath;
    process.env.GITHUB_OWNER = "Vedant-Manjrekar";
    process.env.GITHUB_REPO = "Task_Flow_API";
    process.env.GITHUB_TOKEN = "test-gh-token";
    process.env.GITHUB_API_BASE_URL = "https://api.github.com";
  });

  afterEach(() => {
    closeDb();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("monitors multiple PRs with failing, passing, and pending CI statuses", async () => {
    vi.stubGlobal(
      "fetch",
      buildMockGitHubFetch([
        {
          number: 1,
          title: "Fix filter bug",
          headSha: "sha-1",
          checks: [{ id: 101, name: "test-and-lint", status: "completed", conclusion: "failure" }],
        },
        {
          number: 2,
          title: "Add validation",
          headSha: "sha-2",
          checks: [{ id: 102, name: "test-and-lint", status: "completed", conclusion: "success" }],
        },
        {
          number: 3,
          title: "Refactor service",
          headSha: "sha-3",
          checks: [{ id: 103, name: "test-and-lint", status: "in_progress", conclusion: null }],
        },
      ])
    );

    const res = await runPrMonitorRoute(
      new NextRequest("http://localhost/api/agents/pr-monitor/run", { method: "POST" })
    );
    expect(res.status).toBe(200);

    const report = await res.json();
    expect(report.agent).toBe("pr-monitor");
    expect(report.status).toBe("completed");
    expect(report.summary).toEqual({
      totalPRs: 3,
      failing: 1,
      passing: 1,
      pending: 1,
      newPRs: 3,
      updatedPRs: 0,
    });
    expect(report.pullRequests).toHaveLength(3);
    const pr1 = report.pullRequests.find((p: { number: number }) => p.number === 1);
    const pr2 = report.pullRequests.find((p: { number: number }) => p.number === 2);
    const pr3 = report.pullRequests.find((p: { number: number }) => p.number === 3);

    expect(pr1.events).toEqual(["new_pr", "ci_failure"]);
    expect(pr1.headBranch).toBe("feat/pr-1");
    expect(pr1.baseBranch).toBe("main");

    expect(pr2.events).toEqual(["new_pr", "ci_passing"]);
    expect(pr2.headBranch).toBe("feat/pr-2");
    expect(pr2.baseBranch).toBe("main");

    expect(pr3.events).toEqual(["new_pr", "ci_pending"]);
    expect(pr3.headBranch).toBe("feat/pr-3");
    expect(pr3.baseBranch).toBe("main");

    // Ensure Failure Investigator task_status ('pr_analysis') stays 'pending'.
    const db = getDb(dbPath);
    const taskRows = db
      .prepare("SELECT pr_number, task_type, status FROM task_status ORDER BY pr_number")
      .all() as Array<{ pr_number: number; task_type: string; status: string }>;
    expect(taskRows).toEqual([
      { pr_number: 1, task_type: "pr_analysis", status: "pending" },
      { pr_number: 2, task_type: "pr_analysis", status: "pending" },
      { pr_number: 3, task_type: "pr_analysis", status: "pending" },
    ]);

    // Branch names should be persisted with PR records (used by approval-safe bindings).
    const prRows = db
      .prepare(
        "SELECT pr_number, head_branch, base_branch FROM pull_requests ORDER BY pr_number"
      )
      .all() as Array<{ pr_number: number; head_branch: string; base_branch: string }>;
    expect(prRows).toEqual([
      { pr_number: 1, head_branch: "feat/pr-1", base_branch: "main" },
      { pr_number: 2, head_branch: "feat/pr-2", base_branch: "main" },
      { pr_number: 3, head_branch: "feat/pr-3", base_branch: "main" },
    ]);
  });

  it("detects newly discovered PRs and changed head SHAs without duplicating events on repeated runs", async () => {
    // Cycle 1: PR #1 discovered
    vi.stubGlobal(
      "fetch",
      buildMockGitHubFetch([
        {
          number: 1,
          title: "PR One",
          headSha: "sha-1a",
          checks: [{ id: 101, name: "ci", status: "completed", conclusion: "failure" }],
        },
      ])
    );

    const cycle1 = await runPrMonitorAgent();
    expect(cycle1.summary).toEqual({
      totalPRs: 1,
      failing: 1,
      passing: 0,
      pending: 0,
      newPRs: 1,
      updatedPRs: 0,
    });

    // Cycle 2: Repeated run with identical state -> no newPRs, no updatedPRs, no duplicate DB events
    const cycle2 = await runPrMonitorAgent();
    expect(cycle2.summary).toEqual({
      totalPRs: 1,
      failing: 1,
      passing: 0,
      pending: 0,
      newPRs: 0,
      updatedPRs: 0,
    });
    expect(cycle2.pullRequests[0].events).toEqual(["ci_failure"]);

    const db = getDb(dbPath);
    const eventsAfterCycle2 = db
      .prepare("SELECT pr_number, head_sha, event_type FROM monitoring_events ORDER BY id")
      .all();
    expect(eventsAfterCycle2).toHaveLength(2);

    // Cycle 3: PR #1 head SHA changes and passes, PR #2 is newly discovered
    vi.stubGlobal(
      "fetch",
      buildMockGitHubFetch([
        {
          number: 1,
          title: "PR One",
          headSha: "sha-1b",
          checks: [{ id: 101, name: "ci", status: "completed", conclusion: "success" }],
        },
        {
          number: 2,
          title: "PR Two",
          headSha: "sha-2a",
          checks: [{ id: 102, name: "ci", status: "completed", conclusion: "failure" }],
        },
      ])
    );

    const cycle3 = await runPrMonitorAgent();
    expect(cycle3.summary).toEqual({
      totalPRs: 2,
      failing: 1,
      passing: 1,
      pending: 0,
      newPRs: 1,
      updatedPRs: 1,
    });

    const pr1 = cycle3.pullRequests.find((p) => p.number === 1)!;
    expect(pr1.headSha).toBe("sha-1b");
    expect(pr1.headBranch).toBe("feat/pr-1");
    expect(pr1.baseBranch).toBe("main");
    expect(pr1.events).toEqual(["head_sha_changed", "ci_passing"]);

    const pr2 = cycle3.pullRequests.find((p) => p.number === 2)!;
    expect(pr2.headBranch).toBe("feat/pr-2");
    expect(pr2.baseBranch).toBe("main");
    expect(pr2.events).toEqual(["new_pr", "ci_failure"]);
  });

  it("handles GitHub synchronization failure cleanly and releases concurrency lock", async () => {
    vi.stubGlobal("fetch", buildMockGitHubFetch([], { failSync: true }));

    const failRes = await runPrMonitorRoute(
      new NextRequest("http://localhost/api/agents/pr-monitor/run", { method: "POST" })
    );
    expect(failRes.status).toBe(502);
    const errBody = await failRes.json();
    expect(errBody.error.code).toBe("GITHUB_API_ERROR");

    const db = getDb(dbPath);
    const failedRun = db
      .prepare("SELECT status, error_message FROM monitoring_runs ORDER BY id DESC LIMIT 1")
      .get() as { status: string; error_message: string };
    expect(failedRun.status).toBe("failed");
    expect(failedRun.error_message).toContain("403");

    // Subsequent run succeeds after failure released the lock
    vi.stubGlobal("fetch", buildMockGitHubFetch([]));
    const retryRes = await runPrMonitorRoute(
      new NextRequest("http://localhost/api/agents/pr-monitor/run", { method: "POST" })
    );
    expect(retryRes.status).toBe(200);
  });

  it("handles an empty open PR list cleanly", async () => {
    vi.stubGlobal("fetch", buildMockGitHubFetch([]));

    const report = await runPrMonitorAgent();
    expect(report.status).toBe("completed");
    expect(report.summary).toEqual({
      totalPRs: 0,
      failing: 0,
      passing: 0,
      pending: 0,
      newPRs: 0,
      updatedPRs: 0,
    });
    expect(report.pullRequests).toEqual([]);
  });

  it("rejects concurrent monitoring runs on the same database", async () => {
    vi.stubGlobal("fetch", buildMockGitHubFetch([], { delayMs: 40 }));

    const firstRun = runPrMonitorAgent();
    await expect(runPrMonitorAgent()).rejects.toBeInstanceOf(ConflictError);

    const completed = await firstRun;
    expect(completed.status).toBe("completed");
  });

  it("produces PR monitor output that satisfies approval-binding branch/SHA fields", async () => {
    vi.stubGlobal(
      "fetch",
      buildMockGitHubFetch([
        {
          number: 1,
          title: "Fix filter bug",
          headSha: "sha-1",
          checks: [{ id: 101, name: "ci", status: "completed", conclusion: "failure" }],
        },
      ])
    );

    const report = await runPrMonitorAgent();
    const pr = report.pullRequests[0];

    const binding = extractWorkflowApprovalBinding(
      [
        {
          nodeId: "pr_monitor",
          status: "succeeded",
          output: { content: report },
        },
        {
          nodeId: "coding_worker",
          status: "succeeded",
          output: {
            content: {
              prNumber: 1,
              workspaceId: "pr-1-f0-ws-123",
              originalHeadSha: "sha-1",
              status: "completed",
            },
          },
        },
        {
          nodeId: "verification",
          status: "succeeded",
          output: {
            content: {
              prNumber: 1,
              workspaceId: "pr-1-f0-ws-123",
              originalHeadSha: "sha-1",
              overallStatus: "passed",
            },
          },
        },
        {
          nodeId: "sonarqube_gate",
          status: "succeeded",
          output: {
            content: {
              prNumber: 1,
              headSha: "sha-1",
              gateStatus: "passed",
              passed: true,
            },
          },
        },
      ],
      1
    );

    expect(pr.headBranch).toBe("feat/pr-1");
    expect(pr.baseBranch).toBe("main");
    expect(binding).toEqual({
      ok: true,
      binding: {
        prNumber: 1,
        workspaceId: "pr-1-f0-ws-123",
        headBranch: "feat/pr-1",
        baseBranch: "main",
        headSha: "sha-1",
      },
    });
  });
});
