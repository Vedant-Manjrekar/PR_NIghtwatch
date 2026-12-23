import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as runVerificationRoute } from "@/app/api/agents/verification/run/route";
import { loadConfig } from "@/config/env";
import { closeDb, getDb } from "@/db/client";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { VerificationsRepository } from "@/db/repositories/verifications";
import type { FailureInvestigatorReport } from "@/lib/agents/failure-investigator";
import {
  buildSanitizedVerificationEnv,
  computeOverallVerificationStatus,
  parseTestCounts,
  runVerificationAgent,
  SafeCommandRunner,
  validateIntendedFix,
  type VerificationCommandRunner,
} from "@/lib/agents/verification";
import { NotFoundError, ValidationError } from "@/lib/errors";

function createGitWorkspaceFixture(
  workspacesDir: string,
  options: {
    workspaceId: string;
    packageJson?: Record<string, unknown> | null;
    lockfile?: "package-lock.json" | "pnpm-lock.yaml" | "yarn.lock" | null;
    yarnBerry?: boolean;
    withNodeModules?: boolean;
    modifyFile?: { path: string; content: string } | null;
  }
): { workspacePath: string; headSha: string } {
  const wsPath = path.join(workspacesDir, options.workspaceId);
  fs.mkdirSync(path.join(wsPath, "src/services"), { recursive: true });

  fs.writeFileSync(
    path.join(wsPath, "src/services/taskService.js"),
    "export function getAllTasks(tasks) {\n  return tasks.filter(t => t.completed);\n}\n"
  );

  if (options.packageJson !== null) {
    fs.writeFileSync(
      path.join(wsPath, "package.json"),
      JSON.stringify(
        options.packageJson ?? {
          name: "task-flow-api",
          version: "1.0.0",
          scripts: {
            test: "jest",
            lint: "eslint .",
          },
          dependencies: {
            express: "^4.18.2",
          },
          devDependencies: {
            jest: "^29.0.0",
          },
        },
        null,
        2
      )
    );
  }

  if (options.lockfile === "package-lock.json") {
    fs.writeFileSync(path.join(wsPath, "package-lock.json"), "{}");
  } else if (options.lockfile === "pnpm-lock.yaml") {
    fs.writeFileSync(path.join(wsPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  } else if (options.lockfile === "yarn.lock") {
    fs.writeFileSync(
      path.join(wsPath, "yarn.lock"),
      options.yarnBerry ? "__metadata:\n  version: 8\n" : "# yarn lockfile v1\n"
    );
  }

  execFileSync("git", ["init"], { cwd: wsPath });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: wsPath });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: wsPath });
  execFileSync(
    "git",
    ["remote", "add", "origin", "https://github.com/Vedant-Manjrekar/Task_Flow_API.git"],
    { cwd: wsPath }
  );
  execFileSync("git", ["add", "."], { cwd: wsPath });
  execFileSync("git", ["commit", "-m", "initial pr head"], { cwd: wsPath });

  const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: wsPath,
    encoding: "utf8",
  }).trim();

  if (options.withNodeModules) {
    fs.mkdirSync(path.join(wsPath, "node_modules"), { recursive: true });
  }

  if (options.modifyFile) {
    const target = path.join(wsPath, options.modifyFile.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, options.modifyFile.content);
  }

  return { workspacePath: wsPath, headSha };
}

function seedPrAndInvestigation(
  dbPath: string,
  prNumber: number,
  headSha: string
) {
  const db = getDb(dbPath);
  const now = "2026-12-19T11:00:00.000Z";

  new PullRequestsRepository(db).upsert({
    githubPrId: 1000 + prNumber,
    prNumber,
    owner: "Vedant-Manjrekar",
    repo: "Task_Flow_API",
    title: `PR #${prNumber}`,
    description: "Demo PR",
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

  const invReport: FailureInvestigatorReport = {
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
      findings: [
        {
          title: "Incorrect task filtering",
          severity: "high",
          category: "bug",
          findingType: "confirmed",
          file: "src/services/taskService.js",
          line: 2,
          evidence: "return tasks.filter(t => t.completed);",
          explanation: "Filters out incomplete tasks.",
          suggestedFix: "Return all tasks.",
          confidence: "high",
        },
      ],
      suggestedFixSummary: "Return all tasks.",
    },
    timestamp: now,
  };

  new InvestigationsRepository(db).saveReport(invReport, headSha);
}

describe("Verification Agent", () => {
  let tmpDir: string;
  let dbPath: string;
  let workspacesDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-verify-"));
    dbPath = path.join(tmpDir, "verify-test.db");
    workspacesDir = path.join(tmpDir, "workspaces");
    fs.mkdirSync(workspacesDir, { recursive: true });

    process.env.DATABASE_PATH = dbPath;
    process.env.WORKSPACES_DIR = workspacesDir;
    process.env.GITHUB_OWNER = "Vedant-Manjrekar";
    process.env.GITHUB_REPO = "Task_Flow_API";
    process.env.GITHUB_TOKEN = "secret-gh-token";
    process.env.GEMINI_API_KEY = "secret-gemini-key";
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    closeDb();
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("verifies a valid workspace: installs deps via npm ci, passes tests & lint, validates fix, and persists report", async () => {
    const workspaceId = "pr-1-f0-2026-12-19T11-37-10-304Z-1324c49f";
    const { headSha } = createGitWorkspaceFixture(workspacesDir, {
      workspaceId,
      lockfile: "package-lock.json",
      modifyFile: {
        path: "src/services/taskService.js",
        content: "export function getAllTasks(tasks) {\n  return tasks;\n}\n",
      },
    });
    seedPrAndInvestigation(dbPath, 1, headSha);

    const calls: Array<{ bin: string; args: string[]; restrictNetwork: boolean }> = [];
    const mockRunner: VerificationCommandRunner = {
      async run(opts) {
        calls.push({
          bin: opts.bin,
          args: opts.args,
          restrictNetwork: opts.restrictNetwork,
        });
        if (opts.args[0] === "ci") {
          return {
            exitCode: 0,
            stdout: "added 120 packages in 2s",
            stderr: "",
            durationMs: 200,
            timedOut: false,
            truncated: false,
            errorMessage: null,
          };
        }
        if (opts.args[0] === "test") {
          return {
            exitCode: 0,
            stdout: "Tests: 5 passed, 5 total",
            stderr: "",
            durationMs: 300,
            timedOut: false,
            truncated: false,
            errorMessage: null,
          };
        }
        return {
          exitCode: 0,
          stdout: "0 errors",
          stderr: "",
          durationMs: 100,
          timedOut: false,
          truncated: false,
          errorMessage: null,
        };
      },
    };

    const report = await runVerificationAgent(
      { prNumber: 1, workspaceId },
      { commandRunner: mockRunner }
    );

    expect(report.agent).toBe("verification");
    expect(report.overallStatus).toBe("passed");
    expect(report.dependencyInstall.status).toBe("passed");
    expect(report.dependencyInstall.command).toBe("npm ci --include=dev");
    expect(report.testResult.status).toBe("passed");
    expect(report.testResult.passedCount).toBe(5);
    expect(report.testResult.failedCount).toBe(0);
    expect(report.lintResult.status).toBe("passed");
    expect(report.fixValidation.status).toBe("validated");
    expect(report.fixValidation.targetFileModified).toBe(true);
    expect(report.modifiedFiles).toEqual(["src/services/taskService.js"]);
    expect(report.securityLimitations.length).toBeGreaterThan(0);

    // Network restricted during test & lint, allowed during install
    expect(calls).toEqual([
      { bin: "npm", args: ["ci", "--include=dev"], restrictNetwork: false },
      { bin: "npm", args: ["test"], restrictNetwork: true },
      { bin: "npm", args: ["run", "lint"], restrictNetwork: true },
    ]);

    const persisted = new VerificationsRepository(getDb(dbPath)).findLatestByPrAndWorkspace(
      1,
      workspaceId
    );
    expect(persisted?.overallStatus).toBe("passed");
  });

  it("rejects invalid workspace IDs and PR/workspace mismatches", async () => {
    const badFormatRes = await runVerificationRoute(
      new NextRequest("http://localhost/api/agents/verification/run", {
        method: "POST",
        body: JSON.stringify({ prNumber: 1, workspaceId: "../escape" }),
      })
    );
    expect(badFormatRes.status).toBe(400);

    seedPrAndInvestigation(dbPath, 1, "sha-1");
    seedPrAndInvestigation(dbPath, 2, "sha-2");

    await expect(
      runVerificationAgent({ prNumber: 1, workspaceId: "pr-1-missing-ws" })
    ).rejects.toBeInstanceOf(NotFoundError);

    // Workspace belongs to PR #2, requested for PR #1
    createGitWorkspaceFixture(workspacesDir, {
      workspaceId: "pr-2-f0-ws",
      lockfile: "package-lock.json",
    });
    await expect(
      runVerificationAgent({ prNumber: 1, workspaceId: "pr-2-f0-ws" })
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("handles dependency installation failure (e.g. missing lockfile or npm ci error) without passing tests", async () => {
    const wsNoLock = "pr-1-f0-nolock";
    const { headSha: sha1 } = createGitWorkspaceFixture(workspacesDir, {
      workspaceId: wsNoLock,
      lockfile: null,
      modifyFile: {
        path: "src/services/taskService.js",
        content: "export const ok = true;\n",
      },
    });
    seedPrAndInvestigation(dbPath, 1, sha1);

    const noLockReport = await runVerificationAgent({
      prNumber: 1,
      workspaceId: wsNoLock,
    });
    expect(noLockReport.dependencyInstall.status).toBe("failed");
    expect(noLockReport.testResult.status).toBe("skipped");
    expect(noLockReport.overallStatus).toBe("failed");

    const wsFailInstall = "pr-1-f0-failci";
    createGitWorkspaceFixture(workspacesDir, {
      workspaceId: wsFailInstall,
      lockfile: "pnpm-lock.yaml",
      modifyFile: {
        path: "src/services/taskService.js",
        content: "export const ok = true;\n",
      },
    });

    const failRunner: VerificationCommandRunner = {
      async run(opts) {
        expect(opts.bin).toBe("pnpm");
        expect(opts.args).toEqual(["install", "--frozen-lockfile"]);
        return {
          exitCode: 1,
          stdout: "",
          stderr: "ERR_PNPM_OUTDATED_LOCKFILE",
          durationMs: 120,
          timedOut: false,
          truncated: false,
          errorMessage: "Command failed with exit code 1",
        };
      },
    };

    const failReport = await runVerificationAgent(
      { prNumber: 1, workspaceId: wsFailInstall },
      { commandRunner: failRunner }
    );
    expect(failReport.dependencyInstall.status).toBe("failed");
    expect(failReport.testResult.status).toBe("skipped");
    expect(failReport.overallStatus).toBe("failed");
  });

  it("handles test suite failure and distinguishes it from dependency install", async () => {
    const workspaceId = "pr-1-f0-testfail";
    const { headSha } = createGitWorkspaceFixture(workspacesDir, {
      workspaceId,
      lockfile: "yarn.lock",
      yarnBerry: true,
      modifyFile: {
        path: "src/services/taskService.js",
        content: "export function getAllTasks(tasks) {\n  return tasks;\n}\n",
      },
    });
    seedPrAndInvestigation(dbPath, 1, headSha);

    const mockRunner: VerificationCommandRunner = {
      async run(opts) {
        if (opts.args[0] === "install") {
          expect(opts.bin).toBe("yarn");
          expect(opts.args).toEqual(["install", "--immutable"]);
          return {
            exitCode: 0,
            stdout: "YN0000: Done",
            stderr: "",
            durationMs: 100,
            timedOut: false,
            truncated: false,
            errorMessage: null,
          };
        }
        if (opts.args[0] === "test") {
          return {
            exitCode: 1,
            stdout: "Tests: 1 failed, 4 passed, 5 total",
            stderr: "AssertionError",
            durationMs: 250,
            timedOut: false,
            truncated: false,
            errorMessage: "exit code 1",
          };
        }
        return {
          exitCode: 0,
          stdout: "",
          stderr: "",
          durationMs: 50,
          timedOut: false,
          truncated: false,
          errorMessage: null,
        };
      },
    };

    const report = await runVerificationAgent(
      { prNumber: 1, workspaceId },
      { commandRunner: mockRunner }
    );
    expect(report.dependencyInstall.status).toBe("passed");
    expect(report.testResult.status).toBe("failed");
    expect(report.testResult.passedCount).toBe(4);
    expect(report.testResult.failedCount).toBe(1);
    expect(report.overallStatus).toBe("failed");
  });

  it("reports missing test script and missing lint script as not_configured (inconclusive overall)", async () => {
    const workspaceId = "pr-1-f0-notconf";
    const { headSha } = createGitWorkspaceFixture(workspacesDir, {
      workspaceId,
      withNodeModules: true,
      packageJson: {
        name: "demo",
        scripts: {
          test: 'echo "Error: no test specified" && exit 1',
        },
      },
      modifyFile: {
        path: "src/services/taskService.js",
        content: "export function getAllTasks(tasks) {\n  return tasks;\n}\n",
      },
    });
    seedPrAndInvestigation(dbPath, 1, headSha);

    const report = await runVerificationAgent({ prNumber: 1, workspaceId });
    expect(report.testResult.status).toBe("not_configured");
    expect(report.lintResult.status).toBe("not_configured");
    expect(report.overallStatus).toBe("inconclusive");
  });

  it("fails overall verification when lint fails even if tests pass", async () => {
    const workspaceId = "pr-1-f0-lintfail";
    const { headSha } = createGitWorkspaceFixture(workspacesDir, {
      workspaceId,
      withNodeModules: true,
      modifyFile: {
        path: "src/services/taskService.js",
        content: "export function getAllTasks(tasks) {\n  return tasks;\n}\n",
      },
    });
    seedPrAndInvestigation(dbPath, 1, headSha);

    const mockRunner: VerificationCommandRunner = {
      async run(opts) {
        if (opts.args[0] === "test") {
          return {
            exitCode: 0,
            stdout: "Tests: 3 passed, 3 total",
            stderr: "",
            durationMs: 100,
            timedOut: false,
            truncated: false,
            errorMessage: null,
          };
        }
        return {
          exitCode: 1,
          stdout: "",
          stderr: "2 errors found",
          durationMs: 80,
          timedOut: false,
          truncated: false,
          errorMessage: "eslint failed",
        };
      },
    };

    const report = await runVerificationAgent(
      { prNumber: 1, workspaceId },
      { commandRunner: mockRunner }
    );
    expect(report.testResult.status).toBe("passed");
    expect(report.lintResult.status).toBe("failed");
    expect(report.overallStatus).toBe("failed");
  });

  it("enforces execution timeout, output size limits, and credential sanitization in SafeCommandRunner", async () => {
    let seenEnv: Record<string, string | undefined> = {};
    const runner = new SafeCommandRunner(async (_bin, _args, opts) => {
      seenEnv = opts.env;
      return {
        exitCode: 143,
        stdout: "A".repeat(500),
        stderr: "B".repeat(500),
        timedOut: true,
        errorMessage: "Timed out",
      };
    });

    const out = await runner.run({
      bin: "npm",
      args: ["test"],
      cwd: tmpDir,
      timeoutMs: 5000,
      maxOutputBytes: 150,
      restrictNetwork: true,
    });

    expect(out.timedOut).toBe(true);
    expect(out.truncated).toBe(true);
    expect(Buffer.byteLength(out.stdout, "utf8")).toBeLessThanOrEqual(150);
    expect(Buffer.byteLength(out.stderr, "utf8")).toBeLessThanOrEqual(150);
    expect(seenEnv.GITHUB_TOKEN).toBeUndefined();
    expect(seenEnv.GEMINI_API_KEY).toBeUndefined();
    expect(seenEnv.npm_config_offline).toBe("true");
    expect(seenEnv.HTTP_PROXY).toBe("http://127.0.0.1:0");

    const sanitized = buildSanitizedVerificationEnv({
      baseEnv: {
        PATH: "/usr/bin",
        GITHUB_TOKEN: "ghp_123",
        GEMINI_API_KEY: "gem_123",
        OPENAI_API_KEY: "sk_123",
        ANTHROPIC_API_KEY: "ant_123",
      },
      restrictNetwork: false,
    });
    expect(sanitized.GITHUB_TOKEN).toBeUndefined();
    expect(sanitized.GEMINI_API_KEY).toBeUndefined();
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined();
    expect(sanitized.npm_config_offline).toBeUndefined();
  });

  it("validates intended fix alignment and overall status calculation", () => {
    const baseInv = {
      id: 1,
      prNumber: 1,
      headSha: "sha-1",
      provider: "gemini",
      ciStatus: "failing",
      rootCause: "filter bug",
      suggestedFixSummary: "fix",
      findings: [
        {
          title: "Bug",
          severity: "high" as const,
          category: "bug" as const,
          findingType: "confirmed" as const,
          file: "src/services/taskService.js",
          line: 2,
          evidence: "return tasks.filter(t => t.completed);",
          explanation: "bug",
          suggestedFix: "return tasks;",
          confidence: "high" as const,
        },
      ],
      report: {} as FailureInvestigatorReport,
      createdAt: "2026-12-19T00:00:00Z",
    };

    const validated = validateIntendedFix({
      workspaceId: "pr-1-f0-123",
      modifiedFiles: ["src/services/taskService.js"],
      diff: "-  return tasks.filter(t => t.completed);\n+  return tasks;",
      investigation: baseInv,
    });
    expect(validated.status).toBe("validated");

    const partial = validateIntendedFix({
      workspaceId: "pr-1-f0-123",
      modifiedFiles: ["src/services/taskService.js", "README.md"],
      diff: "-  return tasks.filter(t => t.completed);\n+  return tasks;",
      investigation: baseInv,
    });
    expect(partial.status).toBe("partial");
    expect(partial.unrelatedFiles).toEqual(["README.md"]);

    const notValidated = validateIntendedFix({
      workspaceId: "pr-1-f0-123",
      modifiedFiles: ["src/other.js"],
      diff: "+console.log('hi')",
      investigation: baseInv,
    });
    expect(notValidated.status).toBe("not_validated");

    expect(
      parseTestCounts("Tests: 2 failed, 8 passed, 10 total")
    ).toEqual({ passedCount: 8, failedCount: 2, totalCount: 10 });

    expect(
      computeOverallVerificationStatus({
        hasPackageJson: true,
        dependencyInstall: {
          status: "passed",
          packageManager: "npm",
          command: "npm ci",
          exitCode: 0,
          durationMs: 10,
          stdout: "",
          stderr: "",
          truncated: false,
          errorMessage: null,
        },
        testResult: {
          status: "passed",
          command: "npm test",
          exitCode: 0,
          durationMs: 10,
          passedCount: 1,
          failedCount: 0,
          totalCount: 1,
          stdout: "",
          stderr: "",
          truncated: false,
          errorMessage: null,
        },
        lintResult: {
          status: "not_configured",
          command: null,
          exitCode: null,
          durationMs: 0,
          stdout: "",
          stderr: "",
          truncated: false,
          errorMessage: null,
        },
        modifiedFilesCount: 1,
      })
    ).toBe("passed");

    // Ensure loadConfig defaults exist
    expect(loadConfig().verificationTestTimeoutMs).toBeGreaterThan(0);
  });

  it("overrides NODE_ENV=production, strips prod flags, and isolates node_modules/.bin in PATH", () => {
    const workspacePath = path.join(workspacesDir, "ws-env-test");
    const parentBin = path.join(tmpDir, "parent-nightwatch", "node_modules", ".bin");
    const expectedWorkspaceBin = path.join(path.resolve(workspacePath), "node_modules", ".bin");

    const sanitized = buildSanitizedVerificationEnv({
      workspacePath,
      restrictNetwork: false,
      baseEnv: {
        PATH: [parentBin, "/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter),
        NODE_ENV: "production",
        npm_config_production: "true",
        NPM_CONFIG_PRODUCTION: "true",
        npm_config_omit: "dev",
        NPM_CONFIG_OMIT: "dev",
        npm_config_only: "prod",
        NPM_CONFIG_ONLY: "prod",
        YARN_PRODUCTION: "true",
        NODE_PATH: "/parent/node_modules",
      },
    });

    expect(sanitized.NODE_ENV).toBe("test");
    expect(sanitized.npm_config_production).toBeUndefined();
    expect(sanitized.NPM_CONFIG_PRODUCTION).toBeUndefined();
    expect(sanitized.npm_config_omit).toBeUndefined();
    expect(sanitized.NPM_CONFIG_OMIT).toBeUndefined();
    expect(sanitized.npm_config_only).toBeUndefined();
    expect(sanitized.NPM_CONFIG_ONLY).toBeUndefined();
    expect(sanitized.YARN_PRODUCTION).toBeUndefined();
    expect(sanitized.NODE_PATH).toBeUndefined();

    const pathEntries = (sanitized.PATH ?? "").split(path.delimiter);
    expect(pathEntries[0]).toBe(expectedWorkspaceBin);
    expect(pathEntries).not.toContain(parentBin);
    expect(pathEntries).toContain("/usr/bin");
  });

  it("executes workspace jest and eslint under parent NODE_ENV=production without using parent binaries", async () => {
    const workspaceId = "pr-5-f0-prod-env";
    const { workspacePath, headSha } = createGitWorkspaceFixture(workspacesDir, {
      workspaceId,
      lockfile: "package-lock.json",
      withNodeModules: true,
      modifyFile: {
        path: "src/services/taskService.js",
        content: "export function getAllTasks(tasks) {\n  return tasks;\n}\n",
      },
    });
    seedPrAndInvestigation(dbPath, 5, headSha);

    const parentBinDir = path.join(tmpDir, "parent-app", "node_modules", ".bin");
    fs.mkdirSync(parentBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(parentBinDir, "jest"),
      "#!/bin/sh\necho 'PARENT JEST SHOULD NOT RUN' >&2\nexit 99\n",
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(parentBinDir, "eslint"),
      "#!/bin/sh\necho 'PARENT ESLINT SHOULD NOT RUN' >&2\nexit 99\n",
      { mode: 0o755 }
    );

    const wsBinDir = path.join(workspacePath, "node_modules", ".bin");
    fs.mkdirSync(wsBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsBinDir, "jest"),
      "#!/bin/sh\nif [ \"$NODE_ENV\" = \"production\" ]; then echo 'NODE_ENV leaked as production' >&2; exit 2; fi\necho 'Tests: 2 passed, 2 total'\n",
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(wsBinDir, "eslint"),
      "#!/bin/sh\necho '0 errors'\n",
      { mode: 0o755 }
    );

    vi.stubEnv("NODE_ENV", "production");
    process.env.PATH = `${parentBinDir}${path.delimiter}${originalEnv.PATH ?? "/usr/bin:/bin"}`;

    const report = await runVerificationAgent({ prNumber: 5, workspaceId });

    expect(report.overallStatus).toBe("passed");
    expect(report.testResult.status).toBe("passed");
    expect(report.testResult.passedCount).toBe(2);
    expect(report.lintResult.status).toBe("passed");
  });

  it("fails verification genuinely when workspace jest is missing even if parent node_modules/.bin has jest", async () => {
    const workspaceId = "pr-5-f0-missing-jest";
    const { headSha } = createGitWorkspaceFixture(workspacesDir, {
      workspaceId,
      lockfile: "package-lock.json",
      withNodeModules: true,
      modifyFile: {
        path: "src/services/taskService.js",
        content: "export function getAllTasks(tasks) {\n  return tasks;\n}\n",
      },
    });
    seedPrAndInvestigation(dbPath, 5, headSha);

    const parentBinDir = path.join(tmpDir, "parent-app", "node_modules", ".bin");
    fs.mkdirSync(parentBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(parentBinDir, "jest"),
      "#!/bin/sh\necho 'Tests: 1 passed, 1 total'\n",
      { mode: 0o755 }
    );

    vi.stubEnv("NODE_ENV", "production");
    process.env.PATH = `${parentBinDir}${path.delimiter}${originalEnv.PATH ?? "/usr/bin:/bin"}`;

    const report = await runVerificationAgent({ prNumber: 5, workspaceId });

    expect(report.testResult.status).toBe("failed");
    expect(report.testResult.exitCode).not.toBe(0);
    expect(report.overallStatus).toBe("failed");
  });
});
