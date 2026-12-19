import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getHealth } from "@/app/api/health/route";
import { GET as getPrs } from "@/app/api/prs/route";
import { POST as syncPrs } from "@/app/api/prs/sync/route";
import { GET as getPrDetail } from "@/app/api/prs/[prNumber]/route";
import { GET as getPrChecks } from "@/app/api/prs/[prNumber]/checks/route";
import { GET as getPrLogs } from "@/app/api/prs/[prNumber]/logs/route";
import {
  GET as getPrTaskStatus,
  PATCH as patchPrTaskStatus,
} from "@/app/api/prs/[prNumber]/task-status/route";
import { GET as getWorkflowRunLogs } from "@/app/api/workflows/[runId]/logs/route";
import { closeDb } from "@/db/client";

function createTestPullRequest(prNumber: number, headSha: string) {
  return {
    id: 1000 + prNumber,
    number: prNumber,
    state: "open",
    title: `Add task validation #${prNumber}`,
    body: "Validates incoming task payloads",
    html_url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${prNumber}`,
    user: {
      login: "Vedant-Manjrekar",
      avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
    },
    head: { ref: `feat/pr-${prNumber}`, sha: headSha },
    base: { ref: "main", sha: "base-sha-000" },
    created_at: "2026-12-10T10:00:00Z",
    updated_at: "2026-12-18T12:00:00Z",
  };
}

describe("PR Nightwatch Backend API Integration", () => {
  let tmpDir: string;
  let dbPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-test-"));
    dbPath = path.join(tmpDir, "test.db");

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

  function mockGitHubApi(options: {
    headSha?: string;
    includeSecondPr?: boolean;
    logsBehavior?: "ok" | "expired";
  } = {}) {
    const headSha = options.headSha ?? "sha-abc-123";
    const prs = [createTestPullRequest(7, headSha)];
    if (options.includeSecondPr) {
      prs.push(createTestPullRequest(8, "sha-pr-8"));
    }

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.includes("/pulls?state=open")) {
        return new Response(JSON.stringify(prs), { status: 200 });
      }

      if (url.endsWith("/pulls/7")) {
        return new Response(JSON.stringify(prs[0]), { status: 200 });
      }

      if (url.includes(`/commits/${headSha}/check-runs`)) {
        return new Response(
          JSON.stringify({
            total_count: 2,
            check_runs: [
              {
                id: 501,
                name: "unit-tests",
                head_sha: headSha,
                status: "completed",
                conclusion: "failure",
                details_url: "https://github.com/run/501",
                started_at: "2026-12-18T12:01:00Z",
                completed_at: "2026-12-18T12:02:00Z",
                app: { name: "GitHub Actions" },
              },
              {
                id: 502,
                name: "lint",
                head_sha: headSha,
                status: "completed",
                conclusion: "success",
                details_url: "https://github.com/run/502",
                started_at: "2026-12-18T12:01:00Z",
                completed_at: "2026-12-18T12:01:30Z",
                app: { name: "GitHub Actions" },
              },
            ],
          }),
          { status: 200 }
        );
      }

      if (url.includes("/commits/sha-pr-8/check-runs")) {
        return new Response(JSON.stringify({ total_count: 0, check_runs: [] }), {
          status: 200,
        });
      }

      if (url.includes(`/actions/runs?head_sha=${headSha}`)) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 9001,
                name: "CI Pipeline",
                head_sha: headSha,
                head_branch: "feat/pr-7",
                workflow_id: 42,
                run_number: 15,
                run_attempt: 1,
                event: "pull_request",
                status: "completed",
                conclusion: "failure",
                html_url: "https://github.com/Vedant-Manjrekar/Task_Flow_API/actions/runs/9001",
                logs_url: "https://api.github.com/repos/Vedant-Manjrekar/Task_Flow_API/actions/runs/9001/logs",
                created_at: "2026-12-18T12:01:00Z",
                updated_at: "2026-12-18T12:02:00Z",
              },
            ],
          }),
          { status: 200 }
        );
      }

      if (url.includes("/actions/runs?head_sha=sha-pr-8")) {
        return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), {
          status: 200,
        });
      }

      if (url.endsWith("/actions/runs/9001/logs")) {
        if (options.logsBehavior === "expired") {
          return new Response(JSON.stringify({ message: "Gone" }), { status: 410 });
        }
        const zip = new JSZip();
        zip.file("test/1_Run pytest.txt", "FAILED tests/test_tasks.py::test_create\n");
        const bytes = await zip.generateAsync({ type: "uint8array" });
        return new Response(Buffer.from(bytes), { status: 200 });
      }

      return new Response(JSON.stringify({ message: `Unhandled URL ${url}` }), {
        status: 404,
      });
    });

    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("reports health status and database connectivity", async () => {
    const res = await getHealth();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
    expect(body.repository).toBe("Vedant-Manjrekar/Task_Flow_API");
    expect(body.githubTokenConfigured).toBe(true);
    expect(body.databaseConnected).toBe(true);
  });

  it("syncs PRs, stores CI checks & workflow runs, fetches logs, and updates task status", async () => {
    mockGitHubApi({ includeSecondPr: true });

    // 1. Sync open PRs
    const syncRes = await syncPrs(
      new NextRequest("http://localhost/api/prs/sync", { method: "POST" })
    );
    expect(syncRes.status).toBe(200);
    const syncBody = await syncRes.json();
    expect(syncBody.syncedCount).toBe(2);

    // 2. List PRs filtered by failing CI
    const listRes = await getPrs(
      new NextRequest("http://localhost/api/prs?ciStatus=failing")
    );
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.count).toBe(1);
    expect(listBody.pullRequests[0].prNumber).toBe(7);
    expect(listBody.pullRequests[0].ciSummary.failing).toBe(1);
    expect(listBody.pullRequests[0].ciSummary.passing).toBe(1);
    expect(listBody.pullRequests[0].taskStatus.status).toBe("pending");

    // 3. Fetch PR detail
    const detailRes = await getPrDetail(
      new NextRequest("http://localhost/api/prs/7"),
      { params: { prNumber: "7" } }
    );
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.pullRequest.title).toBe("Add task validation #7");
    expect(detailBody.pullRequest.ciChecks).toHaveLength(2);
    expect(detailBody.pullRequest.workflowRuns).toHaveLength(1);

    // 4. Retrieve CI check results
    const checksRes = await getPrChecks(
      new NextRequest("http://localhost/api/prs/7/checks"),
      { params: { prNumber: "7" } }
    );
    expect(checksRes.status).toBe(200);
    const checksBody = await checksRes.json();
    expect(checksBody.ciSummary.overallStatus).toBe("failing");
    expect(checksBody.workflowRuns[0].githubRunId).toBe(9001);

    // 5. Retrieve workflow logs by PR and by runId
    const logsRes = await getPrLogs(
      new NextRequest("http://localhost/api/prs/7/logs"),
      { params: { prNumber: "7" } }
    );
    expect(logsRes.status).toBe(200);
    const logsBody = await logsRes.json();
    expect(logsBody.workflowRuns[0].logsStatus).toBe("available");
    expect(logsBody.workflowRuns[0].logsFiles[0].content).toContain(
      "FAILED tests/test_tasks.py::test_create"
    );

    const runLogsRes = await getWorkflowRunLogs(
      new NextRequest("http://localhost/api/workflows/9001/logs"),
      { params: { runId: "9001" } }
    );
    expect(runLogsRes.status).toBe(200);
    const runLogsBody = await runLogsRes.json();
    expect(runLogsBody.workflowRun.logsStatus).toBe("available");

    // 6. Update task processing status
    const patchRes = await patchPrTaskStatus(
      new NextRequest("http://localhost/api/prs/7/task-status", {
        method: "PATCH",
        body: JSON.stringify({
          status: "completed",
          summary: "Identified failing test_create assertion",
        }),
      }),
      { params: { prNumber: "7" } }
    );
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.taskStatus.status).toBe("completed");
    expect(patchBody.taskStatus.summary).toBe(
      "Identified failing test_create assertion"
    );

    const getStatusRes = await getPrTaskStatus(
      new NextRequest("http://localhost/api/prs/7/task-status"),
      { params: { prNumber: "7" } }
    );
    expect(getStatusRes.status).toBe(200);
    const getStatusBody = await getStatusRes.json();
    expect(getStatusBody.taskStatuses[0].status).toBe("completed");

    // 7. Re-sync with new head SHA resets task status to pending and marks PR #8 closed
    mockGitHubApi({ headSha: "sha-new-456", includeSecondPr: false });
    const resyncRes = await syncPrs(
      new NextRequest("http://localhost/api/prs/sync", { method: "POST" })
    );
    const resyncBody = await resyncRes.json();
    expect(resyncBody.closedMarkedCount).toBe(1);

    const updatedDetailRes = await getPrDetail(
      new NextRequest("http://localhost/api/prs/7"),
      { params: { prNumber: "7" } }
    );
    const updatedDetail = await updatedDetailRes.json();
    expect(updatedDetail.pullRequest.headSha).toBe("sha-new-456");
    expect(updatedDetail.pullRequest.taskStatuses[0].status).toBe("pending");
  });

  it("handles expired workflow logs gracefully without failing the API response", async () => {
    mockGitHubApi({ logsBehavior: "expired" });
    await syncPrs(
      new NextRequest("http://localhost/api/prs/sync", { method: "POST" })
    );

    const logsRes = await getWorkflowRunLogs(
      new NextRequest("http://localhost/api/workflows/9001/logs"),
      { params: { runId: "9001" } }
    );
    expect(logsRes.status).toBe(200);
    const body = await logsRes.json();
    expect(body.workflowRun.logsStatus).toBe("expired");
    expect(body.workflowRun.logsError).toContain("expired");
  });

  it("validates inputs and returns 400 / 404 responses cleanly", async () => {
    const invalidParamRes = await getPrDetail(
      new NextRequest("http://localhost/api/prs/abc"),
      { params: { prNumber: "abc" } }
    );
    expect(invalidParamRes.status).toBe(400);

    const notFoundRes = await getPrDetail(
      new NextRequest("http://localhost/api/prs/999"),
      { params: { prNumber: "999" } }
    );
    expect(notFoundRes.status).toBe(404);

    const invalidPatchRes = await patchPrTaskStatus(
      new NextRequest("http://localhost/api/prs/7/task-status", {
        method: "PATCH",
        body: JSON.stringify({ status: "bogus" }),
      }),
      { params: { prNumber: "7" } }
    );
    expect(invalidPatchRes.status).toBe(400);
  });
});
