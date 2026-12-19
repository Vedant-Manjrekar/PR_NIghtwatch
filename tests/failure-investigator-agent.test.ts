import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as runFailureInvestigatorRoute } from "@/app/api/agents/failure-investigator/run/route";
import { loadConfig } from "@/config/env";
import { closeDb, getDb } from "@/db/client";
import {
  FailureInvestigatorAgent,
  OpenAIFailureAnalysisProvider,
  resolveFailureAnalysisProvider,
  runFailureInvestigatorAgent,
  type FailureAnalysisProvider,
  type InvestigationEvidence,
} from "@/lib/agents/failure-investigator";
import {
  GitHubApiError,
  ProviderExecutionError,
  ProviderNotConfiguredError,
  ValidationError,
} from "@/lib/errors";

interface MockPrFixture {
  prNumber: number;
  title: string;
  headSha: string;
  checks: Array<{
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
  }>;
  workflowRuns: Array<{
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
  }>;
  files: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    changes: number;
    patch?: string;
  }>;
  logsStatus?: "available" | "expired" | "missing";
  logContent?: string;
  failFilesApi?: boolean;
}

function createMockGitHubFetch(fixture: MockPrFixture) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = typeof input === "string" ? input : input.toString();

    if (url.endsWith(`/pulls/${fixture.prNumber}`)) {
      return new Response(
        JSON.stringify({
          id: 3000 + fixture.prNumber,
          number: fixture.prNumber,
          state: "open",
          title: fixture.title,
          body: `PR #${fixture.prNumber} description`,
          html_url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${fixture.prNumber}`,
          user: { login: "Vedant-Manjrekar" },
          head: { ref: `feat/pr-${fixture.prNumber}`, sha: fixture.headSha },
          base: { ref: "main", sha: "base-sha" },
          created_at: "2026-12-10T10:00:00Z",
          updated_at: "2026-12-19T08:00:00Z",
        }),
        { status: 200 }
      );
    }

    if (url.includes(`/pulls/${fixture.prNumber}/files`)) {
      if (fixture.failFilesApi) {
        return new Response(JSON.stringify({ message: "Internal Server Error" }), {
          status: 500,
        });
      }
      return new Response(
        JSON.stringify(
          fixture.files.map((file, idx) => ({
            sha: `blob-${idx}`,
            ...file,
          }))
        ),
        { status: 200 }
      );
    }

    if (url.includes(`/commits/${fixture.headSha}/check-runs`)) {
      return new Response(
        JSON.stringify({
          total_count: fixture.checks.length,
          check_runs: fixture.checks.map((c) => ({
            id: c.id,
            name: c.name,
            head_sha: fixture.headSha,
            status: c.status,
            conclusion: c.conclusion,
            details_url: `https://github.com/run/${c.id}`,
            started_at: "2026-12-19T08:01:00Z",
            completed_at: "2026-12-19T08:02:00Z",
            app: { name: "GitHub Actions" },
          })),
        }),
        { status: 200 }
      );
    }

    if (url.includes(`/actions/runs?head_sha=${fixture.headSha}`)) {
      return new Response(
        JSON.stringify({
          total_count: fixture.workflowRuns.length,
          workflow_runs: fixture.workflowRuns.map((r) => ({
            id: r.id,
            name: r.name,
            head_sha: fixture.headSha,
            head_branch: `feat/pr-${fixture.prNumber}`,
            workflow_id: 10,
            run_number: 5,
            run_attempt: 1,
            event: "pull_request",
            status: r.status,
            conclusion: r.conclusion,
            html_url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/actions/runs/${r.id}`,
            logs_url: `https://api.github.com/repos/Vedant-Manjrekar/Task_Flow_API/actions/runs/${r.id}/logs`,
            created_at: "2026-12-19T08:01:00Z",
            updated_at: "2026-12-19T08:02:00Z",
          })),
        }),
        { status: 200 }
      );
    }

    if (url.includes("/actions/runs/") && url.endsWith("/logs")) {
      if (fixture.logsStatus === "expired") {
        return new Response(JSON.stringify({ message: "Gone" }), { status: 410 });
      }
      if (fixture.logsStatus === "missing") {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }

      const zip = new JSZip();
      zip.file(
        "test-and-lint/1_Run tests.txt",
        fixture.logContent ?? "FAIL src/services/taskService.test.js\nExpected 3 tasks, received 1\n"
      );
      const bytes = await zip.generateAsync({ type: "uint8array" });
      return new Response(Buffer.from(bytes), { status: 200 });
    }

    return new Response(JSON.stringify({ message: `Unhandled URL ${url}` }), {
      status: 404,
    });
  });
}

describe("Failure Investigator Agent", () => {
  let tmpDir: string;
  let dbPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-investigator-"));
    dbPath = path.join(tmpDir, "investigator-test.db");

    process.env.DATABASE_PATH = dbPath;
    process.env.GITHUB_OWNER = "Vedant-Manjrekar";
    process.env.GITHUB_REPO = "Task_Flow_API";
    process.env.GITHUB_TOKEN = "test-gh-token";
    process.env.GITHUB_API_BASE_URL = "https://api.github.com";
    delete process.env.AI_PROVIDER;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    closeDb();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("investigates a PR with failing CI and available workflow logs", async () => {
    vi.stubGlobal(
      "fetch",
      createMockGitHubFetch({
        prNumber: 1,
        title: "fix: filter completed tasks in getAllTasks",
        headSha: "sha-pr-1",
        checks: [
          { id: 11, name: "test-and-lint", status: "completed", conclusion: "failure" },
          { id: 12, name: "SonarCloud", status: "completed", conclusion: "success" },
        ],
        workflowRuns: [
          { id: 5001, name: "CI", status: "completed", conclusion: "failure" },
        ],
        files: [
          {
            filename: "src/services/taskService.js",
            status: "modified",
            additions: 1,
            deletions: 1,
            changes: 2,
            patch: "@@ -10,1 +10,1 @@\n-return tasks;\n+return tasks.filter(t => t.completed);",
          },
        ],
        logsStatus: "available",
        logContent: "AssertionError: expected getAllTasks() to include incomplete tasks",
      })
    );

    let capturedEvidence: InvestigationEvidence | null = null;
    const mockProvider: FailureAnalysisProvider = {
      name: "mock-provider",
      async analyze(evidence) {
        capturedEvidence = evidence;
        return {
          ciStatus: evidence.ci.overallStatus,
          rootCause: "getAllTasks filters out incomplete tasks.",
          findings: [
            {
              title: "Incorrect task filtering",
              severity: "high",
              category: "bug",
              findingType: "confirmed",
              file: "src/services/taskService.js",
              line: 10,
              evidence: "+return tasks.filter(t => t.completed);",
              explanation: "Incomplete tasks are dropped before returning to callers.",
              suggestedFix: "Return all tasks without filtering by completed status.",
              confidence: "high",
            },
          ],
          suggestedFixSummary: "Restore returning all tasks in getAllTasks.",
        };
      },
    };

    const report = await runFailureInvestigatorAgent(
      { prNumber: 1 },
      { analysisProvider: mockProvider }
    );

    expect(report.agent).toBe("failure-investigator");
    expect(report.status).toBe("completed");
    expect(report.prNumber).toBe(1);
    expect(report.provider).toBe("mock-provider");
    expect(report.evidenceSummary).toEqual({
      ciStatus: "failing",
      failedChecksCount: 1,
      passedChecksCount: 1,
      changedFilesCount: 1,
      diffTruncated: false,
      workflowRunsCount: 1,
      availableLogsRunsCount: 1,
      logsTruncated: false,
    });
    expect(report.investigation.findings[0].findingType).toBe("confirmed");

    expect(capturedEvidence).not.toBeNull();
    expect(capturedEvidence!.ci.failedChecks.map((c) => c.name)).toEqual(["test-and-lint"]);
    expect(capturedEvidence!.ci.passedChecks.map((c) => c.name)).toEqual(["SonarCloud"]);
    expect(capturedEvidence!.workflowRuns[0].logFiles[0].content).toContain(
      "expected getAllTasks() to include incomplete tasks"
    );

    const db = getDb(dbPath);
    const taskRow = db
      .prepare("SELECT status, summary FROM task_status WHERE pr_number = 1 AND task_type = 'pr_analysis'")
      .get() as { status: string; summary: string };
    expect(taskRow.status).toBe("completed");
    expect(taskRow.summary).toBe("getAllTasks filters out incomplete tasks.");
  });

  it("investigates a PR with passing CI and detects a security vulnerability in its diff", async () => {
    vi.stubGlobal(
      "fetch",
      createMockGitHubFetch({
        prNumber: 3,
        title: "refactor: simplify task update assignment",
        headSha: "sha-pr-3",
        checks: [
          { id: 31, name: "test-and-lint", status: "completed", conclusion: "success" },
        ],
        workflowRuns: [
          { id: 5003, name: "CI", status: "completed", conclusion: "success" },
        ],
        files: [
          {
            filename: "src/controllers/taskController.js",
            status: "modified",
            additions: 1,
            deletions: 3,
            changes: 4,
            patch: "@@ -22,3 +22,1 @@\n-Object.assign(task, allowedFields);\n+Object.assign(task, req.body);",
          },
        ],
      })
    );

    const mockProvider: FailureAnalysisProvider = {
      name: "mock-security-provider",
      async analyze(evidence) {
        return {
          ciStatus: evidence.ci.overallStatus,
          rootCause: "Mass-assignment vulnerability allows arbitrary request body fields onto task records.",
          findings: [
            {
              title: "Mass-assignment vulnerability in task update",
              severity: "critical",
              category: "security",
              findingType: "confirmed",
              file: "src/controllers/taskController.js",
              line: 22,
              evidence: "+Object.assign(task, req.body);",
              explanation: "Unsanitized req.body properties overwrite internal task fields.",
              suggestedFix: "Allowlist updatable fields before assigning to task.",
              confidence: "high",
            },
          ],
          suggestedFixSummary: "Explicitly pick allowlisted fields from req.body.",
        };
      },
    };

    const report = await runFailureInvestigatorAgent(
      { prNumber: 3 },
      { analysisProvider: mockProvider }
    );

    expect(report.evidenceSummary.ciStatus).toBe("passing");
    expect(report.investigation.ciStatus).toBe("passing");
    expect(report.investigation.findings[0].category).toBe("security");
    expect(report.investigation.findings[0].severity).toBe("critical");
  });

  it("handles missing or expired workflow logs gracefully", async () => {
    vi.stubGlobal(
      "fetch",
      createMockGitHubFetch({
        prNumber: 2,
        title: "bug: allow empty task titles",
        headSha: "sha-pr-2",
        checks: [
          { id: 21, name: "test-and-lint", status: "completed", conclusion: "failure" },
        ],
        workflowRuns: [
          { id: 5002, name: "CI", status: "completed", conclusion: "failure" },
        ],
        files: [
          {
            filename: "src/validators/taskValidator.js",
            status: "modified",
            additions: 0,
            deletions: 2,
            changes: 2,
            patch: "@@ -4,2 +4,0 @@\n-if (!title.trim()) throw new Error('Title required');",
          },
        ],
        logsStatus: "expired",
      })
    );

    const agent = new FailureInvestigatorAgent({
      analysisProvider: {
        name: "mock-provider",
        async analyze(evidence) {
          expect(evidence.workflowRuns[0].logsStatus).toBe("expired");
          expect(evidence.logsStats.unavailableLogsRuns).toBe(1);
          return {
            ciStatus: evidence.ci.overallStatus,
            rootCause: "Empty title check was removed; logs are expired.",
            findings: [
              {
                title: "Removed empty task title validation",
                severity: "high",
                category: "bug",
                findingType: "hypothesis",
                file: "src/validators/taskValidator.js",
                line: 4,
                evidence: "-if (!title.trim()) throw new Error('Title required');",
                explanation: "Removing empty-string validation likely causes validation tests to fail.",
                suggestedFix: "Restore non-empty title validation.",
                confidence: "medium",
              },
            ],
            suggestedFixSummary: "Restore title validation in taskValidator.js.",
          };
        },
      },
    });

    const report = await agent.run({ prNumber: 2 });
    expect(report.evidenceSummary.availableLogsRunsCount).toBe(0);
    expect(report.investigation.findings[0].findingType).toBe("hypothesis");
  });

  it("handles PRs with no changed files and missing patches cleanly", async () => {
    vi.stubGlobal(
      "fetch",
      createMockGitHubFetch({
        prNumber: 4,
        title: "chore: empty PR",
        headSha: "sha-pr-4",
        checks: [],
        workflowRuns: [],
        files: [],
      })
    );

    const agent = new FailureInvestigatorAgent();
    const evidence = await agent.collectEvidence(4);

    expect(evidence.changedFiles).toEqual([]);
    expect(evidence.diffStats.totalFiles).toBe(0);
    expect(evidence.ci.overallStatus).toBe("none");
  });

  it("enforces diff and log evidence size limits", async () => {
    const bigPatchA = `@@ -1,1 +1,1 @@\n+${"A".repeat(300)}`;
    const bigPatchB = `@@ -1,1 +1,1 @@\n+${"B".repeat(300)}`;
    const bigLog = `${"INFO line\n".repeat(40)}ERROR: out of memory\n`;

    vi.stubGlobal(
      "fetch",
      createMockGitHubFetch({
        prNumber: 5,
        title: "perf: large diff",
        headSha: "sha-pr-5",
        checks: [
          { id: 51, name: "test", status: "completed", conclusion: "failure" },
        ],
        workflowRuns: [
          { id: 5005, name: "CI", status: "completed", conclusion: "failure" },
        ],
        files: [
          {
            filename: "src/a.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            changes: 1,
            patch: bigPatchA,
          },
          {
            filename: "src/b.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            changes: 1,
            patch: bigPatchB,
          },
          {
            filename: "assets/logo.png",
            status: "added",
            additions: 0,
            deletions: 0,
            changes: 0,
          },
        ],
        logContent: bigLog,
      })
    );

    const tightConfig = loadConfig({
      ...process.env,
      MAX_FILE_PATCH_BYTES: "140",
      MAX_DIFF_BYTES: "140",
      MAX_INVESTIGATION_LOG_BYTES: "120",
    });

    const agent = new FailureInvestigatorAgent({ config: tightConfig });
    const evidence = await agent.collectEvidence(5);

    expect(evidence.diffStats.truncated).toBe(true);
    expect(evidence.diffStats.totalStoredPatchBytes).toBeLessThanOrEqual(140);
    expect(evidence.changedFiles[0].patchStatus).toBe("truncated");
    expect(evidence.changedFiles[1].patchStatus).toBe("omitted_size_limit");
    expect(evidence.changedFiles[1].patch).toBeNull();
    expect(evidence.changedFiles[2].patchStatus).toBe("missing");

    expect(evidence.logsStats.truncated).toBe(true);
    expect(evidence.logsStats.totalStoredLogBytes).toBeLessThanOrEqual(120);
    expect(evidence.workflowRuns[0].logFiles[0].content).toContain("ERROR: out of memory");
  });

  it("handles GitHub API failures cleanly", async () => {
    vi.stubGlobal(
      "fetch",
      createMockGitHubFetch({
        prNumber: 6,
        title: "broken files fetch",
        headSha: "sha-pr-6",
        checks: [],
        workflowRuns: [],
        files: [],
        failFilesApi: true,
      })
    );

    const agent = new FailureInvestigatorAgent({
      analysisProvider: {
        name: "unused",
        async analyze() {
          throw new Error("Should not run");
        },
      },
    });

    await expect(agent.run({ prNumber: 6 })).rejects.toBeInstanceOf(GitHubApiError);
  });

  it("handles analysis provider failure and marks task_status as failed", async () => {
    vi.stubGlobal(
      "fetch",
      createMockGitHubFetch({
        prNumber: 7,
        title: "provider failure",
        headSha: "sha-pr-7",
        checks: [
          { id: 71, name: "ci", status: "completed", conclusion: "failure" },
        ],
        workflowRuns: [],
        files: [],
      })
    );

    const failingProvider: FailureAnalysisProvider = {
      name: "broken-llm",
      async analyze() {
        throw new ProviderExecutionError("Upstream model rate limited");
      },
    };

    await expect(
      runFailureInvestigatorAgent(
        { prNumber: 7 },
        { analysisProvider: failingProvider }
      )
    ).rejects.toBeInstanceOf(ProviderExecutionError);

    const db = getDb(dbPath);
    const taskRow = db
      .prepare("SELECT status, error_message FROM task_status WHERE pr_number = 7 AND task_type = 'pr_analysis'")
      .get() as { status: string; error_message: string };
    expect(taskRow.status).toBe("failed");
    expect(taskRow.error_message).toContain("Upstream model rate limited");
  });

  it("validates PR number and returns 503 when no AI provider key is configured", async () => {
    const invalidRes = await runFailureInvestigatorRoute(
      new NextRequest("http://localhost/api/agents/failure-investigator/run", {
        method: "POST",
        body: JSON.stringify({ prNumber: -5 }),
      })
    );
    expect(invalidRes.status).toBe(400);

    const badJsonRes = await runFailureInvestigatorRoute(
      new NextRequest("http://localhost/api/agents/failure-investigator/run", {
        method: "POST",
        body: "{bad",
      })
    );
    expect(badJsonRes.status).toBe(400);

    await expect(
      runFailureInvestigatorAgent({ prNumber: 0 })
    ).rejects.toBeInstanceOf(ValidationError);

    vi.stubGlobal(
      "fetch",
      createMockGitHubFetch({
        prNumber: 1,
        title: "PR 1",
        headSha: "sha-1",
        checks: [],
        workflowRuns: [],
        files: [],
      })
    );

    const unconfiguredRes = await runFailureInvestigatorRoute(
      new NextRequest("http://localhost/api/agents/failure-investigator/run", {
        method: "POST",
        body: JSON.stringify({ prNumber: 1 }),
      })
    );
    expect(unconfiguredRes.status).toBe(503);
    const errBody = await unconfiguredRes.json();
    expect(errBody.error.code).toBe("AI_PROVIDER_NOT_CONFIGURED");
  });

  it("resolves OpenAI provider when configured and parses structured response", async () => {
    const config = loadConfig({
      ...process.env,
      AI_PROVIDER: "openai",
      OPENAI_API_KEY: "test-openai-key",
      OPENAI_MODEL: "gpt-4o-mini",
    });
    const provider = resolveFailureAnalysisProvider(config);
    expect(provider.name).toBe("openai:gpt-4o-mini");

    expect(() =>
      resolveFailureAnalysisProvider(
        loadConfig({ ...process.env, AI_PROVIDER: "anthropic" })
      )
    ).toThrow(ProviderNotConfiguredError);

    const mockFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  ciStatus: "failing",
                  rootCause: "Missing title check",
                  findings: [],
                  suggestedFixSummary: "Add validation check.",
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    });

    const openaiProvider = new OpenAIFailureAnalysisProvider({
      apiKey: "test-key",
      model: "gpt-4o-mini",
      baseUrl: "https://api.openai.com/v1",
      timeoutMs: 5000,
      fetchImpl: mockFetch,
    });

    const analysis = await openaiProvider.analyze({
      pullRequest: {
        number: 1,
        title: "Test",
        description: null,
        author: "dev",
        headBranch: "feat",
        baseBranch: "main",
        headSha: "sha",
        url: "https://github.com/o/r/pull/1",
        state: "open",
        createdAt: "2026-12-19T00:00:00Z",
        updatedAt: "2026-12-19T00:00:00Z",
      },
      ci: {
        overallStatus: "failing",
        summary: { overallStatus: "failing", total: 1, passing: 0, failing: 1, pending: 0, neutral: 0 },
        failedChecks: [],
        passedChecks: [],
        pendingChecks: [],
        neutralChecks: [],
      },
      changedFiles: [],
      diffStats: {
        totalFiles: 0,
        filesWithPatches: 0,
        missingPatches: 0,
        omittedPatches: 0,
        truncated: false,
        totalOriginalPatchBytes: 0,
        totalStoredPatchBytes: 0,
      },
      workflowRuns: [],
      logsStats: {
        totalRuns: 0,
        availableLogsRuns: 0,
        unavailableLogsRuns: 0,
        truncated: false,
        totalStoredLogBytes: 0,
      },
    });

    expect(analysis.rootCause).toBe("Missing title check");
  });
});
