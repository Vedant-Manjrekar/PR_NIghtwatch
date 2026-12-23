import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as runCodingWorkerRoute } from "@/app/api/agents/coding-worker/run/route";
import { loadConfig } from "@/config/env";
import { closeDb, getDb } from "@/db/client";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import {
  buildSanitizedTirionEnv,
  CliTirionAdapter,
  CodingWorkerAgent,
  GitWorkspaceManager,
  runCodingWorkerAgent,
  type IsolatedWorkspace,
  type TirionAdapter,
  type WorkspaceManager,
} from "@/lib/agents/coding-worker";
import type { FailureInvestigatorReport } from "@/lib/agents/failure-investigator";
import {
  ConflictError,
  NotFoundError,
  StaleFindingError,
  ValidationError,
  WorkerExecutionError,
  WorkerUnavailableError,
} from "@/lib/errors";

function seedPrAndInvestigation(
  dbPath: string,
  options: {
    prNumber?: number;
    headSha?: string;
    findingsCount?: number;
  } = {}
) {
  const prNumber = options.prNumber ?? 1;
  const headSha = options.headSha ?? "sha-pr-1";
  const findingsCount = options.findingsCount ?? 1;
  const db = getDb(dbPath);
  const now = "2026-12-19T10:00:00.000Z";

  const prsRepo = new PullRequestsRepository(db);
  prsRepo.upsert({
    githubPrId: 1000 + prNumber,
    prNumber,
    owner: "Vedant-Manjrekar",
    repo: "Task_Flow_API",
    title: `Fix PR #${prNumber}`,
    description: "Test PR",
    author: "Vedant-Manjrekar",
    authorAvatarUrl: null,
    headBranch: `feat/pr-${prNumber}`,
    baseBranch: "main",
    headSha,
    url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${prNumber}`,
    state: "open",
    createdAt: now,
    updatedAt: now,
    syncedAt: now,
  });

  const findings = Array.from({ length: findingsCount }, (_, idx) => ({
    title: `Finding ${idx}: Incorrect task filtering`,
    severity: "high" as const,
    category: "bug" as const,
    findingType: "confirmed" as const,
    file: "src/services/taskService.js",
    line: 10,
    evidence: "return tasks.filter(t => t.completed);",
    explanation: "Filters out incomplete tasks.",
    suggestedFix: "Return all tasks without filtering.",
    confidence: "high" as const,
  }));

  const report: FailureInvestigatorReport = {
    agent: "failure-investigator",
    status: "completed",
    prNumber,
    provider: "gemini:gemini-2.5-flash",
    evidenceSummary: {
      ciStatus: "failing",
      failedChecksCount: 1,
      passedChecksCount: 0,
      changedFilesCount: 1,
      diffTruncated: false,
      workflowRunsCount: 1,
      availableLogsRunsCount: 1,
      logsTruncated: false,
    },
    investigation: {
      ciStatus: "failing",
      rootCause: "Incorrect task filtering in getAllTasks.",
      findings,
      suggestedFixSummary: "Restore returning all tasks.",
    },
    timestamp: now,
  };

  const invRepo = new InvestigationsRepository(db);
  invRepo.saveReport(report, headSha);
}

function mockGitHubPrFetch(prNumber: number, headSha: string) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith(`/pulls/${prNumber}`)) {
      return new Response(
        JSON.stringify({
          id: 1000 + prNumber,
          number: prNumber,
          state: "open",
          title: `Fix PR #${prNumber}`,
          body: "Test PR",
          html_url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${prNumber}`,
          user: { login: "Vedant-Manjrekar" },
          head: { ref: `feat/pr-${prNumber}`, sha: headSha },
          base: { ref: "main", sha: "base-sha" },
          created_at: "2026-12-19T09:00:00Z",
          updated_at: "2026-12-19T10:00:00Z",
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  });
}

describe("Coding Worker Agent & Tirion Integration", () => {
  let tmpDir: string;
  let dbPath: string;
  let workspacesDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-coding-"));
    dbPath = path.join(tmpDir, "coding-test.db");
    workspacesDir = path.join(tmpDir, "workspaces");

    process.env.DATABASE_PATH = dbPath;
    process.env.WORKSPACES_DIR = workspacesDir;
    process.env.GITHUB_OWNER = "Vedant-Manjrekar";
    process.env.GITHUB_REPO = "Task_Flow_API";
    process.env.GITHUB_TOKEN = "secret-gh-token";
    process.env.GEMINI_API_KEY = "secret-gemini-key";
    process.env.GITHUB_API_BASE_URL = "https://api.github.com";
  });

  afterEach(() => {
    closeDb();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("executes Tirion in an isolated git workspace, collects real diff, and leaves original repo untouched", async () => {
    // Create a local seed Git repo to act as the original repository
    const seedRepoDir = path.join(tmpDir, "seed-repo");
    fs.mkdirSync(path.join(seedRepoDir, "src/services"), { recursive: true });
    fs.writeFileSync(
      path.join(seedRepoDir, "src/services/taskService.js"),
      "export function getAllTasks(tasks) {\n  return tasks.filter(t => t.completed);\n}\n"
    );

    execFileSync("git", ["init"], { cwd: seedRepoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: seedRepoDir,
    });
    execFileSync("git", ["config", "user.name", "Test User"], {
      cwd: seedRepoDir,
    });
    execFileSync("git", ["add", "."], { cwd: seedRepoDir });
    execFileSync("git", ["commit", "-m", "faulty PR commit"], {
      cwd: seedRepoDir,
    });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: seedRepoDir,
      encoding: "utf8",
    }).trim();

    seedPrAndInvestigation(dbPath, { prNumber: 1, headSha });
    vi.stubGlobal("fetch", mockGitHubPrFetch(1, headSha));

    const config = loadConfig();
    // Clone from local seedRepoDir into isolated workspace (simulating GitHub remote)
    const isolatedWsDir = path.join(workspacesDir, "pr-1-isolated");
    fs.mkdirSync(workspacesDir, { recursive: true });
    execFileSync("git", ["clone", seedRepoDir, isolatedWsDir]);
    execFileSync("git", ["checkout", "--detach", headSha], {
      cwd: isolatedWsDir,
    });

    const workspaceManager = new GitWorkspaceManager(config);
    vi.spyOn(workspaceManager, "createIsolatedPrWorkspace").mockResolvedValue({
      workspaceId: "pr-1-isolated",
      workspacePath: isolatedWsDir,
      originalHeadSha: headSha,
    });

    // Mock Tirion process runner that edits the isolated workspace and returns result-json
    let capturedArgs: string[] = [];
    let capturedEnv: Record<string, string | undefined> = {};
    const tirionAdapter = new CliTirionAdapter(
      config,
      async (_bin, args, opts) => {
        capturedArgs = args;
        capturedEnv = opts.env;
        expect(opts.cwd).toBe(isolatedWsDir);
        expect(opts.cwd).not.toBe(process.cwd());
        expect(opts.cwd).not.toBe(seedRepoDir);

        fs.writeFileSync(
          path.join(opts.cwd, "src/services/taskService.js"),
          "export function getAllTasks(tasks) {\n  return tasks;\n}\n"
        );

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: "Removed incorrect completed filter in getAllTasks.",
            duration_ms: 1200,
          }),
          stderr: "",
        };
      }
    );

    const report = await runCodingWorkerAgent(
      { prNumber: 1, findingIndex: 0 },
      {
        config,
        workspaceManager,
        tirionAdapter,
      }
    );

    expect(report.agent).toBe("coding-worker");
    expect(report.status).toBe("completed");
    expect(report.worker).toBe("tirion");
    expect(report.originalHeadSha).toBe(headSha);
    expect(report.modifiedFiles).toEqual(["src/services/taskService.js"]);
    expect(report.diff).toContain("-  return tasks.filter(t => t.completed);");
    expect(report.diff).toContain("+  return tasks;");
    expect(report.changesReadyForReview).toBe(true);
    expect(report.committed).toBe(false);
    expect(report.pushed).toBe(false);

    // Verify Tirion CLI flags & stripped secrets
    expect(capturedArgs).toContain("--prompt");
    expect(capturedArgs).toContain("--format");
    expect(capturedArgs).toContain("result-json");
    expect(capturedArgs).toContain("--ephemeral");
    expect(capturedEnv.GITHUB_TOKEN).toBeUndefined();
    expect(capturedEnv.GEMINI_API_KEY).toBeUndefined();

    // Original seed repository remains completely untouched
    const seedContent = fs.readFileSync(
      path.join(seedRepoDir, "src/services/taskService.js"),
      "utf8"
    );
    expect(seedContent).toContain("tasks.filter(t => t.completed)");
    const seedStatus = execFileSync("git", ["status", "--porcelain"], {
      cwd: seedRepoDir,
      encoding: "utf8",
    }).trim();
    expect(seedStatus).toBe("");
  });

  it("strips sensitive env vars in buildSanitizedTirionEnv", () => {
    const sanitized = buildSanitizedTirionEnv({
      PATH: "/usr/bin",
      HOME: "/Users/test",
      GITHUB_TOKEN: "ghp_secret",
      GEMINI_API_KEY: "gem_secret",
      OPENAI_API_KEY: "sk_secret",
      ANTHROPIC_API_KEY: "ant_secret",
      AI_PROVIDER: "gemini",
    });

    expect(sanitized.PATH).toBe("/usr/bin");
    expect(sanitized.HOME).toBe("/Users/test");
    expect(sanitized.GITHUB_TOKEN).toBeUndefined();
    expect(sanitized.GEMINI_API_KEY).toBeUndefined();
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined();
    expect(sanitized.AI_PROVIDER).toBeUndefined();
  });

  it("handles Tirion unavailable (ENOENT), timeout, and non-zero exit code", async () => {
    const config = loadConfig();

    const unavailableAdapter = new CliTirionAdapter(config, async () => {
      const err = new Error("spawn tirion ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    });

    await expect(
      unavailableAdapter.execute({
        workspacePath: tmpDir,
        prompt: "fix",
        timeoutMs: 5000,
        maxOutputBytes: 4096,
      })
    ).rejects.toBeInstanceOf(WorkerUnavailableError);

    const timeoutAdapter = new CliTirionAdapter(config, async () => ({
      exitCode: 143,
      stdout: "",
      stderr: "Terminated",
      killed: true,
    }));

    await expect(
      timeoutAdapter.execute({
        workspacePath: tmpDir,
        prompt: "fix",
        timeoutMs: 5000,
        maxOutputBytes: 4096,
      })
    ).rejects.toMatchObject({
      statusCode: 504,
      code: "WORKER_TIMEOUT",
    });

    const failedAdapter = new CliTirionAdapter(config, async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "Model request failed",
    }));

    await expect(
      failedAdapter.execute({
        workspacePath: tmpDir,
        prompt: "fix",
        timeoutMs: 5000,
        maxOutputBytes: 4096,
      })
    ).rejects.toBeInstanceOf(WorkerExecutionError);
  });

  it("rejects stale findings when PR head SHA has changed since investigation", async () => {
    seedPrAndInvestigation(dbPath, { prNumber: 1, headSha: "old-sha-111" });
    vi.stubGlobal("fetch", mockGitHubPrFetch(1, "new-sha-222"));

    const agent = new CodingWorkerAgent();
    await expect(
      agent.run({ prNumber: 1, findingIndex: 0 })
    ).rejects.toBeInstanceOf(StaleFindingError);
  });

  it("rejects missing investigation reports and out-of-range findingIndex", async () => {
    await expect(
      runCodingWorkerAgent({ prNumber: 99, findingIndex: 0 })
    ).rejects.toBeInstanceOf(NotFoundError);

    seedPrAndInvestigation(dbPath, {
      prNumber: 2,
      headSha: "sha-2",
      findingsCount: 1,
    });

    await expect(
      runCodingWorkerAgent({ prNumber: 2, findingIndex: 3 })
    ).rejects.toBeInstanceOf(ValidationError);

    const badRouteRes = await runCodingWorkerRoute(
      new NextRequest("http://localhost/api/agents/coding-worker/run", {
        method: "POST",
        body: JSON.stringify({ prNumber: -1, findingIndex: 0 }),
      })
    );
    expect(badRouteRes.status).toBe(400);
  });

  it("handles empty Git diff cleanly with changesReadyForReview = false", async () => {
    seedPrAndInvestigation(dbPath, { prNumber: 3, headSha: "sha-3" });
    vi.stubGlobal("fetch", mockGitHubPrFetch(3, "sha-3"));

    const mockWs: WorkspaceManager = {
      async createIsolatedPrWorkspace(): Promise<IsolatedWorkspace> {
        return {
          workspaceId: "ws-empty",
          workspacePath: tmpDir,
          originalHeadSha: "sha-3",
        };
      },
      async collectChanges() {
        return {
          modifiedFiles: [],
          diff: "",
          diffTruncated: false,
          diffSummary: "No files were modified in the workspace.",
        };
      },
    };

    const mockTirion: TirionAdapter = {
      name: "tirion",
      async execute() {
        return {
          exitCode: 0,
          summary: "Finding is stale; no changes needed.",
          stdout: "",
          stderr: "",
          durationMs: 100,
          sessionId: null,
        };
      },
    };

    const report = await runCodingWorkerAgent(
      { prNumber: 3, findingIndex: 0 },
      { workspaceManager: mockWs, tirionAdapter: mockTirion }
    );

    expect(report.modifiedFiles).toEqual([]);
    expect(report.diff).toBe("");
    expect(report.changesReadyForReview).toBe(false);
    expect(report.workerSummary).toContain("stale");
  });

  it("prevents concurrent coding jobs for the same PR and finding", async () => {
    seedPrAndInvestigation(dbPath, { prNumber: 1, headSha: "sha-1" });
    vi.stubGlobal("fetch", mockGitHubPrFetch(1, "sha-1"));

    const mockWs: WorkspaceManager = {
      async createIsolatedPrWorkspace(): Promise<IsolatedWorkspace> {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return {
          workspaceId: "ws-lock",
          workspacePath: tmpDir,
          originalHeadSha: "sha-1",
        };
      },
      async collectChanges() {
        return {
          modifiedFiles: ["a.ts"],
          diff: "diff",
          diffTruncated: false,
          diffSummary: "1 file changed",
        };
      },
    };

    const mockTirion: TirionAdapter = {
      name: "tirion",
      async execute() {
        return {
          exitCode: 0,
          summary: "Fixed",
          stdout: "",
          stderr: "",
          durationMs: 50,
          sessionId: null,
        };
      },
    };

    const first = runCodingWorkerAgent(
      { prNumber: 1, findingIndex: 0 },
      { workspaceManager: mockWs, tirionAdapter: mockTirion }
    );

    await expect(
      runCodingWorkerAgent(
        { prNumber: 1, findingIndex: 0 },
        { workspaceManager: mockWs, tirionAdapter: mockTirion }
      )
    ).rejects.toBeInstanceOf(ConflictError);

    const completed = await first;
    expect(completed.status).toBe("completed");
  });
});
