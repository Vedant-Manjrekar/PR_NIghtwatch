import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as runGitHubPushRoute } from "@/app/api/agents/github-push/run/route";
import { loadConfig, type AppConfig } from "@/config/env";
import { createDatabase } from "@/db/client";
import { CiChecksRepository } from "@/db/repositories/ci-checks";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { PushRecordsRepository } from "@/db/repositories/push-records";
import { VerificationsRepository } from "@/db/repositories/verifications";
import {
  GitWorkspaceManager,
  type ExecFileFn,
} from "@/lib/agents/coding-worker/workspace";
import { runGitHubPushAgent } from "@/lib/agents/github-push";
import { GitHubClient } from "@/services/github-client";

const HEAD_SHA = "abc1234567890abcdef1234567890abcdef12345";
const PUSHED_SHA = "def9876543210fedcba9876543210fedcba98765";
const WORKSPACE_ID = "pr-42-f0-2026-12-20T00-00-00-000Z-1234abcd";

function makeTestConfig(tmpDir: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({
      GITHUB_TOKEN: "ghp_super_secret_test_token_12345",
      GITHUB_OWNER: "Vedant-Manjrekar",
      GITHUB_REPO: "Task_Flow_API",
      DATABASE_PATH: path.join(tmpDir, "test.db"),
      WORKSPACES_DIR: path.join(tmpDir, "workspaces"),
      OMEGA_RUN_STORE_PATH: path.join(tmpDir, "workflow-runs.json"),
    }),
    ...overrides,
  };
}

function seedPrAndArtifacts(
  db: Database.Database,
  options: {
    prNumber?: number;
    headSha?: string;
    headBranch?: string;
    baseBranch?: string;
    verificationStatus?: "passed" | "failed" | "inconclusive" | "none";
    verificationSha?: string;
    investigationSha?: string | "none";
    sonarStatus?: "completed" | "in_progress" | "none";
    sonarConclusion?: string | null;
    sonarSha?: string;
  } = {}
) {
  const prNumber = options.prNumber ?? 42;
  const headSha = options.headSha ?? HEAD_SHA;
  const headBranch = options.headBranch ?? "fix/task-filter";
  const baseBranch = options.baseBranch ?? "main";

  const prsRepo = new PullRequestsRepository(db);
  prsRepo.upsert({
    githubPrId: 1000 + prNumber,
    prNumber,
    owner: "Vedant-Manjrekar",
    repo: "Task_Flow_API",
    title: "Fix task filter",
    description: "Fix task filter bug",
    author: "Vedant-Manjrekar",
    authorAvatarUrl: null,
    headBranch,
    baseBranch,
    headSha,
    url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${prNumber}`,
    state: "open",
    createdAt: "2026-12-19T10:00:00Z",
    updatedAt: "2026-12-19T11:00:00Z",
    syncedAt: "2026-12-19T11:00:00Z",
  });

  if (options.investigationSha !== "none") {
    const invRepo = new InvestigationsRepository(db);
    const invSha = options.investigationSha ?? headSha;
    invRepo.saveReport(
      {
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
          rootCause: "Task filter drops active items",
          suggestedFixSummary: "Fix predicate",
          findings: [
            {
              title: "Fix task filter predicate",
              severity: "high",
              category: "bug",
              file: "src/services/taskService.js",
              line: 12,
              evidence: "filter returned empty",
              suggestedFix: "return tasks",
              findingType: "confirmed",
              explanation: "Filter drops active items",
              confidence: "high",
            },
          ],
        },
        timestamp: "2026-12-19T11:05:00Z",
      },
      invSha
    );
  }

  if (options.verificationStatus !== "none") {
    const verRepo = new VerificationsRepository(db);
    const status = options.verificationStatus ?? "passed";
    verRepo.saveReport({
      agent: "verification",
      overallStatus: status,
      prNumber,
      workspaceId: WORKSPACE_ID,
      originalHeadSha: options.verificationSha ?? headSha,
      modifiedFiles: ["src/services/taskService.js"],
      diffSummary: "1 file changed",
      executionErrors: [],
      dependencyInstall: {
        status: "passed",
        packageManager: "npm",
        command: "npm ci",
        exitCode: 0,
        durationMs: 100,
        stdout: "ok",
        stderr: "",
        truncated: false,
        errorMessage: null,
      },
      testResult: {
        status: status === "failed" ? "failed" : "passed",
        command: "npm test",
        exitCode: status === "failed" ? 1 : 0,
        durationMs: 200,
        passedCount: 5,
        failedCount: status === "failed" ? 1 : 0,
        totalCount: 5,
        stdout: "ok",
        stderr: "",
        truncated: false,
        errorMessage: null,
      },
      lintResult: {
        status: "passed",
        command: "npm run lint",
        exitCode: 0,
        durationMs: 50,
        stdout: "ok",
        stderr: "",
        truncated: false,
        errorMessage: null,
      },
      fixValidation: {
        status: status === "inconclusive" ? "partial" : "validated",
        findingIndex: 0,
        findingTitle: "Fix task filter predicate",
        targetFile: "src/services/taskService.js",
        targetFileModified: true,
        modifiedFiles: ["src/services/taskService.js"],
        unrelatedFiles: [],
        evidenceAddressed: true,
        notes: ["Validated fix"],
      },
      securityLimitations: [],
      timestamp: "2026-12-19T11:10:00Z",
    });
  }

  if (options.sonarStatus !== "none") {
    const checksRepo = new CiChecksRepository(db);
    const sonarSha = options.sonarSha ?? headSha;
    checksRepo.replaceForPrCommit(prNumber, sonarSha, [
      {
        prNumber,
        githubCheckId: 9001,
        headSha: sonarSha,
        name: "SonarCloud Code Analysis",
        appName: "SonarCloud",
        appSlug: "sonarcloud",
        checkKind: "sonarqube",
        status: options.sonarStatus ?? "completed",
        conclusion:
          options.sonarConclusion !== undefined
            ? options.sonarConclusion
            : "success",
        normalizedStatus:
          options.sonarStatus === "in_progress"
            ? "pending"
            : options.sonarConclusion === "failure"
              ? "failing"
              : "passing",
        detailsUrl: "https://sonarcloud.io/project/overview",
        startedAt: "2026-12-19T11:00:00Z",
        completedAt: "2026-12-19T11:01:00Z",
        syncedAt: "2026-12-19T11:02:00Z",
      },
    ]);
  }
}

function createWorkspaceDir(config: AppConfig, workspaceId = WORKSPACE_ID): string {
  const wsPath = path.join(config.workspacesDir, workspaceId);
  fs.mkdirSync(path.join(wsPath, ".git"), { recursive: true });
  return wsPath;
}

function makeGitHubFetchMock(options: {
  prNumber?: number;
  headBranch?: string;
  baseBranch?: string;
  headSha?: string;
  state?: string;
  headRepoFullName?: string;
} = {}): typeof fetch {
  return vi.fn<typeof fetch>(async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    const prNumber = options.prNumber ?? 42;
    if (url.endsWith(`/pulls/${prNumber}`)) {
      return new Response(
        JSON.stringify({
          id: 1000 + prNumber,
          number: prNumber,
          title: "Fix task filter",
          body: "Fix",
          state: options.state ?? "open",
          html_url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${prNumber}`,
          created_at: "2026-12-19T10:00:00Z",
          updated_at: "2026-12-19T11:00:00Z",
          user: { login: "Vedant-Manjrekar", avatar_url: null },
          head: {
            ref: options.headBranch ?? "fix/task-filter",
            sha: options.headSha ?? HEAD_SHA,
            repo: {
              full_name:
                options.headRepoFullName ?? "Vedant-Manjrekar/Task_Flow_API",
            },
          },
          base: {
            ref: options.baseBranch ?? "main",
            sha: "base000000000000000000000000000000000000",
          },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  });
}

function makeMockExecFile(options: {
  localHeadSha?: string;
  remoteBranchSha?: string;
  modifiedFiles?: string[];
  pushError?: string;
  gitCalls?: string[][];
} = {}): ExecFileFn {
  let committed = false;
  return async (_file, args) => {
    options.gitCalls?.push(args);
    const cmd = args.filter((a) => !a.startsWith("http.extraHeader="));

    if (cmd[0] === "rev-parse" && cmd[1] === "HEAD") {
      return {
        stdout: `${committed ? PUSHED_SHA : (options.localHeadSha ?? HEAD_SHA)}\n`,
        stderr: "",
      };
    }
    if (cmd[0] === "remote" && cmd[1] === "get-url") {
      return {
        stdout: "https://github.com/Vedant-Manjrekar/Task_Flow_API.git\n",
        stderr: "",
      };
    }
    if (cmd[0] === "status" && cmd[1] === "--porcelain") {
      const files = options.modifiedFiles ?? ["src/services/taskService.js"];
      return {
        stdout: files.map((f) => ` M ${f}`).join("\n"),
        stderr: "",
      };
    }
    if (cmd[0] === "diff" && cmd[1] === "--stat") {
      return { stdout: " 1 file changed, 2 insertions(+)\n", stderr: "" };
    }
    if (cmd[0] === "diff") {
      return { stdout: "diff --git a/src/services/taskService.js b/src/services/taskService.js\n", stderr: "" };
    }
    if (cmd[0] === "fetch") {
      return { stdout: "", stderr: "" };
    }
    if (cmd[0] === "rev-parse" && cmd[1]?.startsWith("refs/remotes/origin/")) {
      return {
        stdout: `${options.remoteBranchSha ?? HEAD_SHA}\n`,
        stderr: "",
      };
    }
    if (cmd[0] === "add") {
      return { stdout: "", stderr: "" };
    }
    if (cmd.includes("commit")) {
      committed = true;
      return { stdout: "[detached HEAD] fix\n", stderr: "" };
    }
    if (cmd[0] === "push" || (cmd[0] === "-c" && cmd[1] === "push")) {
      if (options.pushError) {
        throw new Error(options.pushError);
      }
      return { stdout: "", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
}

describe("GitHub Push Agent (mocked Git & GitHub)", () => {
  let tmpDir: string;
  let db: Database.Database;
  let config: AppConfig;

  let originalOmegaHome: string | undefined;

  beforeEach(() => {
    originalOmegaHome = process.env.OMEGA_HOME;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-push-"));
    process.env.OMEGA_HOME = path.join(tmpDir, ".omega-home");
    config = makeTestConfig(tmpDir);
    db = createDatabase(config.databasePath);
  });

  afterEach(() => {
    if (originalOmegaHome === undefined) {
      delete process.env.OMEGA_HOME;
    } else {
      process.env.OMEGA_HOME = originalOmegaHome;
    }
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("pushes to original PR source branch when all gates pass and Omega approval is recorded", async () => {
    seedPrAndArtifacts(db);
    createWorkspaceDir(config);

    const pushRepo = new PushRecordsRepository(db);
    pushRepo.recordApproval({
      omegaRunId: "omega-run-1",
      approvalId: "github-push-approval",
      prNumber: 42,
      workspaceId: WORKSPACE_ID,
      headBranch: "fix/task-filter",
      baseBranch: "main",
      headSha: HEAD_SHA,
      decision: "approved",
      approvedBy: "vedant",
      reason: "Looks clean",
    });

    const gitCalls: string[][] = [];
    const workspaceManager = new GitWorkspaceManager(
      config,
      makeMockExecFile({ gitCalls })
    );
    const githubClient = new GitHubClient(config, makeGitHubFetchMock());

    const report = await runGitHubPushAgent(
      {
        prNumber: 42,
        workspaceId: WORKSPACE_ID,
        omegaRunId: "omega-run-1",
        approvalId: "github-push-approval",
      },
      { db, config, githubClient, workspaceManager }
    );

    expect(report.status).toBe("completed");
    expect(report.headBranch).toBe("fix/task-filter");
    expect(report.baseBranch).toBe("main");
    expect(report.originalHeadSha).toBe(HEAD_SHA);
    expect(report.pushedCommitSha).toBe(PUSHED_SHA);
    expect(report.autonomous).toBe(false);
    expect(report.approvedBy).toBe("vedant");

    const pushCmd = gitCalls.find((args) => args.includes("push"));
    expect(pushCmd).toBeDefined();
    expect(pushCmd).toContain("HEAD:refs/heads/fix/task-filter");
    expect(pushCmd).not.toContain("--force");
    expect(pushCmd).not.toContain("--force-with-lease");

    const latestExec = pushRepo.findLatestExecutionByPrAndWorkspace(42, WORKSPACE_ID);
    expect(latestExec?.status).toBe("pushed");
    expect(latestExec?.pushedCommitSha).toBe(PUSHED_SHA);
    expect(latestExec?.approvalRecordId).toBeGreaterThan(0);
  });

  it("blocks push when Omega approval is missing (default ALLOW_AUTONOMOUS_PUSH=false)", async () => {
    seedPrAndArtifacts(db);
    createWorkspaceDir(config);

    const gitCalls: string[][] = [];
    const workspaceManager = new GitWorkspaceManager(
      config,
      makeMockExecFile({ gitCalls })
    );
    const githubClient = new GitHubClient(config, makeGitHubFetchMock());

    await expect(
      runGitHubPushAgent(
        { prNumber: 42, workspaceId: WORKSPACE_ID },
        { db, config, githubClient, workspaceManager }
      )
    ).rejects.toThrow(/Human approval via Omega workflow is required/i);

    expect(gitCalls.some((args) => args.includes("push"))).toBe(false);
    const pushRepo = new PushRecordsRepository(db);
    expect(pushRepo.findLatestExecutionByPrAndWorkspace(42, WORKSPACE_ID)?.status).toBe("rejected");
  });

  it("rejects HTTP route requests that attempt to supply an untrusted approvedBy field", async () => {
    const req = new Request("http://localhost:3000/api/agents/github-push/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prNumber: 42,
        workspaceId: WORKSPACE_ID,
        approvedBy: "spoofed-user",
      }),
    });

    const res = await runGitHubPushRoute(req as never);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("blocks push when Omega approval was explicitly rejected", async () => {
    seedPrAndArtifacts(db);
    createWorkspaceDir(config);

    const pushRepo = new PushRecordsRepository(db);
    pushRepo.recordApproval({
      omegaRunId: "omega-run-rej",
      approvalId: "github-push-approval",
      prNumber: 42,
      decision: "rejected",
      approvedBy: "vedant",
      reason: "Needs manual refactor",
    });

    const gitCalls: string[][] = [];
    const workspaceManager = new GitWorkspaceManager(
      config,
      makeMockExecFile({ gitCalls })
    );
    const githubClient = new GitHubClient(config, makeGitHubFetchMock());

    await expect(
      runGitHubPushAgent(
        {
          prNumber: 42,
          workspaceId: WORKSPACE_ID,
          omegaRunId: "omega-run-rej",
          approvalId: "github-push-approval",
        },
        { db, config, githubClient, workspaceManager }
      )
    ).rejects.toThrow(/rejected/i);

    expect(gitCalls.some((args) => args.includes("push"))).toBe(false);
  });

  it("rejects failed or inconclusive verification reports", async () => {
    for (const badStatus of ["failed", "inconclusive", "none"] as const) {
      const subDir = fs.mkdtempSync(path.join(tmpDir, `ver-${badStatus}-`));
      const subCfg = makeTestConfig(subDir);
      const subDb = createDatabase(subCfg.databasePath);
      try {
        seedPrAndArtifacts(subDb, { verificationStatus: badStatus });
        createWorkspaceDir(subCfg);

        const workspaceManager = new GitWorkspaceManager(subCfg, makeMockExecFile());
        const githubClient = new GitHubClient(subCfg, makeGitHubFetchMock());

        await expect(
          runGitHubPushAgent(
            { prNumber: 42, workspaceId: WORKSPACE_ID },
            { db: subDb, config: subCfg, githubClient, workspaceManager }
          )
        ).rejects.toThrow();
      } finally {
        subDb.close();
      }
    }
  });

  it("rejects failed, pending, or missing SonarQube Quality Gate", async () => {
    for (const scenario of [
      { sonarStatus: "completed" as const, sonarConclusion: "failure" },
      { sonarStatus: "in_progress" as const, sonarConclusion: null },
      { sonarStatus: "none" as const, sonarConclusion: null },
    ]) {
      const subDir = fs.mkdtempSync(path.join(tmpDir, "qg-"));
      const subCfg = makeTestConfig(subDir);
      const subDb = createDatabase(subCfg.databasePath);
      try {
        seedPrAndArtifacts(subDb, scenario);
        createWorkspaceDir(subCfg);

        const workspaceManager = new GitWorkspaceManager(subCfg, makeMockExecFile());
        const githubClient = new GitHubClient(subCfg, makeGitHubFetchMock());

        await expect(
          runGitHubPushAgent(
            { prNumber: 42, workspaceId: WORKSPACE_ID },
            { db: subDb, config: subCfg, githubClient, workspaceManager }
          )
        ).rejects.toThrow(/SonarQube Quality Gate did not pass/i);
      } finally {
        subDb.close();
      }
    }
  });

  it("rejects stale remote branch when remote SHA moved after workspace creation", async () => {
    seedPrAndArtifacts(db);
    createWorkspaceDir(config);

    const pushRepo = new PushRecordsRepository(db);
    pushRepo.recordApproval({
      omegaRunId: "omega-run-stale",
      approvalId: "github-push-approval",
      prNumber: 42,
      workspaceId: WORKSPACE_ID,
      headBranch: "fix/task-filter",
      baseBranch: "main",
      headSha: HEAD_SHA,
      decision: "approved",
      approvedBy: "vedant",
    });

    const gitCalls: string[][] = [];
    const workspaceManager = new GitWorkspaceManager(
      config,
      makeMockExecFile({
        remoteBranchSha: "9999999999999999999999999999999999999999",
        gitCalls,
      })
    );
    const githubClient = new GitHubClient(config, makeGitHubFetchMock());

    await expect(
      runGitHubPushAgent(
        {
          prNumber: 42,
          workspaceId: WORKSPACE_ID,
          omegaRunId: "omega-run-stale",
          approvalId: "github-push-approval",
        },
        { db, config, githubClient, workspaceManager }
      )
    ).rejects.toThrow(/Remote branch 'fix\/task-filter' moved/i);

    expect(gitCalls.some((args) => args.includes("push"))).toBe(false);
  });

  it("refuses to push to base branch", async () => {
    seedPrAndArtifacts(db, { headBranch: "main", baseBranch: "main" });
    createWorkspaceDir(config);

    const workspaceManager = new GitWorkspaceManager(config, makeMockExecFile());
    const githubClient = new GitHubClient(
      config,
      makeGitHubFetchMock({ headBranch: "main", baseBranch: "main" })
    );

    await expect(
      runGitHubPushAgent(
        { prNumber: 42, workspaceId: WORKSPACE_ID },
        { db, config, githubClient, workspaceManager }
      )
    ).rejects.toThrow(/head branch equals base branch/i);
  });

  it("handles insufficient GitHub write permissions safely without leaking token", async () => {
    seedPrAndArtifacts(db);
    createWorkspaceDir(config);

    const pushRepo = new PushRecordsRepository(db);
    pushRepo.recordApproval({
      omegaRunId: "omega-run-perm",
      approvalId: "github-push-approval",
      prNumber: 42,
      workspaceId: WORKSPACE_ID,
      headBranch: "fix/task-filter",
      baseBranch: "main",
      headSha: HEAD_SHA,
      decision: "approved",
      approvedBy: "vedant",
    });

    const workspaceManager = new GitWorkspaceManager(
      config,
      makeMockExecFile({
        pushError: `remote: Write access to repository not granted. fatal: unable to access 'https://x-access-token:${config.githubToken}@github.com/Vedant-Manjrekar/Task_Flow_API.git/': The requested URL returned error: 403`,
      })
    );
    const githubClient = new GitHubClient(config, makeGitHubFetchMock());

    let caughtError: unknown;
    try {
      await runGitHubPushAgent(
        {
          prNumber: 42,
          workspaceId: WORKSPACE_ID,
          omegaRunId: "omega-run-perm",
          approvalId: "github-push-approval",
        },
        { db, config, githubClient, workspaceManager }
      );
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const msg = (caughtError as Error).message;
    expect(msg).toMatch(/Contents: Read and write/i);
    expect(msg).not.toContain(config.githubToken!);

    const latestExec = pushRepo.findLatestExecutionByPrAndWorkspace(42, WORKSPACE_ID);
    expect(latestExec?.status).toBe("failed");
    expect(latestExec?.errorMessage).not.toContain(config.githubToken!);
  });

  it("supports explicit ALLOW_AUTONOMOUS_PUSH=true mode when configured", async () => {
    const autoConfig = makeTestConfig(tmpDir, { allowAutonomousPush: true });
    seedPrAndArtifacts(db);
    createWorkspaceDir(autoConfig);

    const workspaceManager = new GitWorkspaceManager(autoConfig, makeMockExecFile());
    const githubClient = new GitHubClient(autoConfig, makeGitHubFetchMock());

    const report = await runGitHubPushAgent(
      { prNumber: 42, workspaceId: WORKSPACE_ID },
      { db, config: autoConfig, githubClient, workspaceManager }
    );

    expect(report.status).toBe("completed");
    expect(report.autonomous).toBe(true);
    expect(report.pushedCommitSha).toBe(PUSHED_SHA);
  });

  it("verifies approval from Omega FileWorkflowRunStore when resumed", async () => {
    seedPrAndArtifacts(db);
    createWorkspaceDir(config);

    const store = new FileWorkflowRunStore(config.omegaRunStorePath);
    await store.save({
      workflow: {
        id: "pr-nightwatch-orchestration",
        name: "PR Nightwatch",
        entryNodeIds: ["input"],
        nodes: [{ id: "input", kind: "input" }],
        edges: [],
      },
      input: { input: { prNumber: 42, findingIndex: 0 } },
      run: {
        id: "omega-stored-run-1",
        workflowId: "pr-nightwatch-orchestration",
        traceId: "trace-1",
        supersteps: 1,
        status: "succeeded",
        startedAt: "2026-12-19T11:00:00Z",
        endedAt: "2026-12-19T11:05:00Z",
        output: {},
        steps: [
          {
            nodeId: "pr_monitor",
            kind: "tool",
            status: "succeeded",
            superstep: 0,
            startedAt: "2026-12-19T11:01:00Z",
            endedAt: "2026-12-19T11:01:05Z",
            input: {},
            output: {
              content: {
                pullRequests: [
                  {
                    prNumber: 42,
                    headBranch: "fix/task-filter",
                    baseBranch: "main",
                    headSha: HEAD_SHA,
                  },
                ],
              },
            },
          },
          {
            nodeId: "coding_worker",
            kind: "tool",
            status: "succeeded",
            superstep: 1,
            startedAt: "2026-12-19T11:02:00Z",
            endedAt: "2026-12-19T11:02:30Z",
            input: {},
            output: {
              content: {
                prNumber: 42,
                workspaceId: WORKSPACE_ID,
                originalHeadSha: HEAD_SHA,
              },
            },
          },
          {
            nodeId: "push_approval",
            kind: "approval",
            status: "succeeded",
            superstep: 2,
            startedAt: "2026-12-19T11:04:00Z",
            endedAt: "2026-12-19T11:04:01Z",
            input: {},
            output: {
              kind: "approval",
              nodeId: "push_approval",
              approvalId: "github-push-approval",
              approved: true,
              approvedBy: "omega-reviewer",
              reason: "Verified",
            },
          },
        ],
        checkpoints: [],
      },
    });

    const workspaceManager = new GitWorkspaceManager(config, makeMockExecFile());
    const githubClient = new GitHubClient(config, makeGitHubFetchMock());

    const report = await runGitHubPushAgent(
      {
        prNumber: 42,
        workspaceId: WORKSPACE_ID,
        omegaRunId: "omega-stored-run-1",
        approvalId: "github-push-approval",
      },
      { db, config, githubClient, workspaceManager, workflowRunStore: store }
    );

    expect(report.status).toBe("completed");
    expect(report.approvedBy).toBe("omega-reviewer");

    const pushRepo = new PushRecordsRepository(db);
    const persistedApproval = pushRepo.findApprovalByRunAndId(
      "omega-stored-run-1",
      "github-push-approval"
    );
    expect(persistedApproval?.workspaceId).toBe(WORKSPACE_ID);
    expect(persistedApproval?.headBranch).toBe("fix/task-filter");
    expect(persistedApproval?.baseBranch).toBe("main");
    expect(persistedApproval?.headSha).toBe(HEAD_SHA);
  });

  it("rejects push_approvals records with missing binding fields", async () => {
    const missingCases = [
      {
        name: "workspace_id",
        overrides: { workspaceId: null },
        pattern: /missing required workspace_id binding/i,
      },
      {
        name: "head_branch",
        overrides: { headBranch: null },
        pattern: /missing required head_branch binding/i,
      },
      {
        name: "base_branch",
        overrides: { baseBranch: null },
        pattern: /missing required base_branch binding/i,
      },
      {
        name: "head_sha",
        overrides: { headSha: null },
        pattern: /missing required head_sha binding/i,
      },
    ];

    for (const testCase of missingCases) {
      const subDir = fs.mkdtempSync(path.join(tmpDir, `missing-${testCase.name}-`));
      const subCfg = makeTestConfig(subDir);
      const subDb = createDatabase(subCfg.databasePath);
      try {
        seedPrAndArtifacts(subDb);
        createWorkspaceDir(subCfg);

        const pushRepo = new PushRecordsRepository(subDb);
        pushRepo.recordApproval({
          omegaRunId: `omega-missing-${testCase.name}`,
          approvalId: "github-push-approval",
          prNumber: 42,
          workspaceId: WORKSPACE_ID,
          headBranch: "fix/task-filter",
          baseBranch: "main",
          headSha: HEAD_SHA,
          decision: "approved",
          approvedBy: "vedant",
          ...testCase.overrides,
        });

        const gitCalls: string[][] = [];
        const workspaceManager = new GitWorkspaceManager(
          subCfg,
          makeMockExecFile({ gitCalls })
        );
        const githubClient = new GitHubClient(subCfg, makeGitHubFetchMock());

        await expect(
          runGitHubPushAgent(
            {
              prNumber: 42,
              workspaceId: WORKSPACE_ID,
              omegaRunId: `omega-missing-${testCase.name}`,
              approvalId: "github-push-approval",
            },
            { db: subDb, config: subCfg, githubClient, workspaceManager }
          )
        ).rejects.toThrow(testCase.pattern);

        expect(gitCalls.some((args) => args.includes("push"))).toBe(false);
      } finally {
        subDb.close();
      }
    }
  });

  it("rejects push_approvals records with mismatched PR, workspace, branch, base branch, or head SHA", async () => {
    const mismatchCases = [
      {
        name: "pr_number",
        overrides: { prNumber: 99 },
        pattern: /belongs to PR #99, not PR #42/i,
      },
      {
        name: "workspace_id",
        overrides: { workspaceId: "pr-42-other-workspace" },
        pattern: /belongs to workspace 'pr-42-other-workspace'/i,
      },
      {
        name: "head_branch",
        overrides: { headBranch: "bug/other-branch" },
        pattern: /granted for branch 'bug\/other-branch'/i,
      },
      {
        name: "base_branch",
        overrides: { baseBranch: "develop" },
        pattern: /granted for base branch 'develop', not 'main'/i,
      },
      {
        name: "head_sha",
        overrides: { headSha: "1111111111111111111111111111111111111111" },
        pattern: /granted for SHA 1111111111111111111111111111111111111111/i,
      },
    ];

    for (const testCase of mismatchCases) {
      const subDir = fs.mkdtempSync(path.join(tmpDir, `mismatch-${testCase.name}-`));
      const subCfg = makeTestConfig(subDir);
      const subDb = createDatabase(subCfg.databasePath);
      try {
        seedPrAndArtifacts(subDb);
        createWorkspaceDir(subCfg);

        if (testCase.overrides.prNumber && testCase.overrides.prNumber !== 42) {
          seedPrAndArtifacts(subDb, { prNumber: testCase.overrides.prNumber });
        }

        const pushRepo = new PushRecordsRepository(subDb);
        pushRepo.recordApproval({
          omegaRunId: `omega-mismatch-${testCase.name}`,
          approvalId: "github-push-approval",
          prNumber: 42,
          workspaceId: WORKSPACE_ID,
          headBranch: "fix/task-filter",
          baseBranch: "main",
          headSha: HEAD_SHA,
          decision: "approved",
          approvedBy: "vedant",
          ...testCase.overrides,
        });

        const gitCalls: string[][] = [];
        const workspaceManager = new GitWorkspaceManager(
          subCfg,
          makeMockExecFile({ gitCalls })
        );
        const githubClient = new GitHubClient(subCfg, makeGitHubFetchMock());

        await expect(
          runGitHubPushAgent(
            {
              prNumber: 42,
              workspaceId: WORKSPACE_ID,
              omegaRunId: `omega-mismatch-${testCase.name}`,
              approvalId: "github-push-approval",
            },
            { db: subDb, config: subCfg, githubClient, workspaceManager }
          )
        ).rejects.toThrow(testCase.pattern);

        expect(gitCalls.some((args) => args.includes("push"))).toBe(false);
      } finally {
        subDb.close();
      }
    }
  });

  it("ensures an approval for one Omega workflow run cannot authorize another run", async () => {
    seedPrAndArtifacts(db);
    createWorkspaceDir(config);

    const pushRepo = new PushRecordsRepository(db);
    pushRepo.recordApproval({
      omegaRunId: "omega-run-A",
      approvalId: "github-push-approval",
      prNumber: 42,
      workspaceId: WORKSPACE_ID,
      headBranch: "fix/task-filter",
      baseBranch: "main",
      headSha: HEAD_SHA,
      decision: "approved",
      approvedBy: "vedant",
    });

    const gitCalls: string[][] = [];
    const workspaceManager = new GitWorkspaceManager(
      config,
      makeMockExecFile({ gitCalls })
    );
    const githubClient = new GitHubClient(config, makeGitHubFetchMock());

    await expect(
      runGitHubPushAgent(
        {
          prNumber: 42,
          workspaceId: WORKSPACE_ID,
          omegaRunId: "omega-run-B",
          approvalId: "github-push-approval",
        },
        { db, config, githubClient, workspaceManager }
      )
    ).rejects.toThrow(/Omega run 'omega-run-B' was not found/i);

    expect(gitCalls.some((args) => args.includes("push"))).toBe(false);
  });

  it("rejects FileWorkflowRunStore approval when workflow outputs have missing or mismatched binding", async () => {
    seedPrAndArtifacts(db);
    createWorkspaceDir(config);

    const store = new FileWorkflowRunStore(config.omegaRunStorePath);
    await store.save({
      workflow: {
        id: "pr-nightwatch-orchestration",
        name: "PR Nightwatch",
        entryNodeIds: ["input"],
        nodes: [{ id: "input", kind: "input" }],
        edges: [],
      },
      input: { input: { prNumber: 42, findingIndex: 0 } },
      run: {
        id: "omega-stored-mismatch",
        workflowId: "pr-nightwatch-orchestration",
        traceId: "trace-2",
        supersteps: 1,
        status: "succeeded",
        startedAt: "2026-12-19T11:00:00Z",
        endedAt: "2026-12-19T11:05:00Z",
        output: {},
        steps: [
          {
            nodeId: "pr_monitor",
            kind: "tool",
            status: "succeeded",
            superstep: 0,
            startedAt: "2026-12-19T11:01:00Z",
            endedAt: "2026-12-19T11:01:05Z",
            input: {},
            output: {
              content: {
                pullRequests: [
                  {
                    prNumber: 42,
                    headBranch: "fix/task-filter",
                    baseBranch: "develop",
                    headSha: HEAD_SHA,
                  },
                ],
              },
            },
          },
          {
            nodeId: "coding_worker",
            kind: "tool",
            status: "succeeded",
            superstep: 1,
            startedAt: "2026-12-19T11:02:00Z",
            endedAt: "2026-12-19T11:02:30Z",
            input: {},
            output: {
              content: {
                prNumber: 42,
                workspaceId: WORKSPACE_ID,
                originalHeadSha: HEAD_SHA,
              },
            },
          },
          {
            nodeId: "push_approval",
            kind: "approval",
            status: "succeeded",
            superstep: 2,
            startedAt: "2026-12-19T11:04:00Z",
            endedAt: "2026-12-19T11:04:01Z",
            input: {},
            output: {
              kind: "approval",
              nodeId: "push_approval",
              approvalId: "github-push-approval",
              approved: true,
              approvedBy: "omega-reviewer",
            },
          },
        ],
        checkpoints: [],
      },
    });

    const gitCalls: string[][] = [];
    const workspaceManager = new GitWorkspaceManager(
      config,
      makeMockExecFile({ gitCalls })
    );
    const githubClient = new GitHubClient(config, makeGitHubFetchMock());

    await expect(
      runGitHubPushAgent(
        {
          prNumber: 42,
          workspaceId: WORKSPACE_ID,
          omegaRunId: "omega-stored-mismatch",
          approvalId: "github-push-approval",
        },
        { db, config, githubClient, workspaceManager, workflowRunStore: store }
      )
    ).rejects.toThrow(/granted for base branch 'develop', not 'main'/i);

    expect(gitCalls.some((args) => args.includes("push"))).toBe(false);
  });
});
