import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { VerificationsRepository } from "@/db/repositories/verifications";
import { GitWorkspaceManager } from "@/lib/agents/coding-worker/workspace";
import type { WorkspaceManager } from "@/lib/agents/coding-worker/types";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { validateIntendedFix } from "./fix-validator";
import { parseTestCounts, SafeCommandRunner } from "./runner";
import type {
  DependencyInstallResult,
  LintExecutionResult,
  PackageManager,
  TestExecutionResult,
  VerificationCommandRunner,
  VerificationDependencies,
  VerificationOverallStatus,
  VerificationReport,
  VerificationRunOptions,
} from "./types";

interface PackageJsonShape {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  packageManager?: string;
}

const DEFAULT_SECURITY_LIMITATIONS = [
  "Workspace isolation uses a separate Git checkout and sanitized environment variables rather than a container or VM.",
  "Network access during test/lint execution is restricted via environment/proxy settings (best-effort) because nested OS sandbox-exec is not guaranteed on all hosts.",
  "Package manager dependency installation may execute package lifecycle scripts; treat PR code and dependencies as untrusted.",
];

const globalForVerificationLocks = globalThis as unknown as {
  __prNightwatchVerificationLocks?: Set<string>;
};

function getVerificationLockSet(): Set<string> {
  if (!globalForVerificationLocks.__prNightwatchVerificationLocks) {
    globalForVerificationLocks.__prNightwatchVerificationLocks = new Set<string>();
  }
  return globalForVerificationLocks.__prNightwatchVerificationLocks;
}

function acquireVerificationLock(
  db: Database.Database,
  prNumber: number,
  workspaceId: string
): () => void {
  const locks = getVerificationLockSet();
  const lockKey = `${db.name || "memory"}:pr:${prNumber}:ws:${workspaceId}`;

  if (locks.has(lockKey)) {
    throw new ConflictError(
      `Verification is already running for PR #${prNumber} workspace '${workspaceId}'`
    );
  }

  locks.add(lockKey);
  return () => {
    locks.delete(lockKey);
  };
}

function readPackageJson(workspacePath: string): PackageJsonShape | null {
  const pkgPath = path.join(workspacePath, "package.json");
  if (!fs.existsSync(pkgPath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(pkgPath, "utf8")) as PackageJsonShape;
  } catch {
    return null;
  }
}

function detectPackageManager(
  workspacePath: string,
  pkg: PackageJsonShape | null
): {
  packageManager: PackageManager;
  lockfile: string | null;
  yarnBerry: boolean;
} {
  if (fs.existsSync(path.join(workspacePath, "pnpm-lock.yaml"))) {
    return { packageManager: "pnpm", lockfile: "pnpm-lock.yaml", yarnBerry: false };
  }
  if (fs.existsSync(path.join(workspacePath, "yarn.lock"))) {
    const yarnLock = fs.readFileSync(path.join(workspacePath, "yarn.lock"), "utf8");
    const yarnBerry = yarnLock.includes("__metadata:");
    return { packageManager: "yarn", lockfile: "yarn.lock", yarnBerry };
  }
  if (fs.existsSync(path.join(workspacePath, "package-lock.json"))) {
    return { packageManager: "npm", lockfile: "package-lock.json", yarnBerry: false };
  }
  if (fs.existsSync(path.join(workspacePath, "npm-shrinkwrap.json"))) {
    return { packageManager: "npm", lockfile: "npm-shrinkwrap.json", yarnBerry: false };
  }

  const pmField = pkg?.packageManager?.toLowerCase() ?? "";
  if (pmField.startsWith("pnpm@")) {
    return { packageManager: "pnpm", lockfile: null, yarnBerry: false };
  }
  if (pmField.startsWith("yarn@")) {
    return { packageManager: "yarn", lockfile: null, yarnBerry: false };
  }
  if (pmField.startsWith("npm@") || pkg) {
    return { packageManager: "npm", lockfile: null, yarnBerry: false };
  }

  return { packageManager: "unknown", lockfile: null, yarnBerry: false };
}

function hasDeclaredDependencies(pkg: PackageJsonShape | null): boolean {
  if (!pkg) return false;
  const deps = Object.keys(pkg.dependencies ?? {}).length;
  const devDeps = Object.keys(pkg.devDependencies ?? {}).length;
  return deps + devDeps > 0;
}

function isPlaceholderTestScript(script: string | undefined): boolean {
  if (!script || !script.trim()) return true;
  return script.includes("no test specified");
}

export function computeOverallVerificationStatus(options: {
  hasPackageJson: boolean;
  dependencyInstall: DependencyInstallResult;
  testResult: TestExecutionResult;
  lintResult: LintExecutionResult;
  modifiedFilesCount: number;
}): VerificationOverallStatus {
  if (!options.hasPackageJson) {
    return "inconclusive";
  }

  if (
    options.dependencyInstall.status === "failed" ||
    options.dependencyInstall.status === "error"
  ) {
    return "failed";
  }

  if (
    options.testResult.status === "failed" ||
    options.testResult.status === "error"
  ) {
    return "failed";
  }

  if (
    options.lintResult.status === "failed" ||
    options.lintResult.status === "error"
  ) {
    return "failed";
  }

  if (options.testResult.status !== "passed") {
    return "inconclusive";
  }

  if (options.modifiedFilesCount === 0) {
    return "inconclusive";
  }

  if (
    options.lintResult.status === "passed" ||
    options.lintResult.status === "not_configured"
  ) {
    return "passed";
  }

  return "inconclusive";
}

export class VerificationAgent {
  private readonly config: AppConfig;
  private readonly db: Database.Database;
  private readonly prsRepo: PullRequestsRepository;
  private readonly investigationsRepo: InvestigationsRepository;
  private readonly verificationsRepo: VerificationsRepository;
  private readonly workspaceManager: WorkspaceManager;
  private readonly commandRunner: VerificationCommandRunner;

  constructor(deps: VerificationDependencies = {}) {
    this.config = deps.config ?? loadConfig();
    this.db = deps.db ?? getDb(this.config.databasePath);
    this.prsRepo = new PullRequestsRepository(this.db);
    this.investigationsRepo = new InvestigationsRepository(this.db);
    this.verificationsRepo = new VerificationsRepository(this.db);
    this.workspaceManager =
      deps.workspaceManager ?? new GitWorkspaceManager(this.config);
    this.commandRunner = deps.commandRunner ?? new SafeCommandRunner();
  }

  private async installDependencies(
    workspacePath: string,
    pkg: PackageJsonShape | null
  ): Promise<DependencyInstallResult> {
    const { packageManager, lockfile, yarnBerry } = detectPackageManager(
      workspacePath,
      pkg
    );

    if (!pkg) {
      return {
        status: "not_configured",
        packageManager,
        command: null,
        exitCode: null,
        durationMs: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        errorMessage: "No package.json found in workspace.",
      };
    }

    const nodeModulesExists = fs.existsSync(path.join(workspacePath, "node_modules"));
    if (nodeModulesExists) {
      return {
        status: "passed",
        packageManager,
        command: null,
        exitCode: 0,
        durationMs: 0,
        stdout: "Dependencies already present in workspace node_modules.",
        stderr: "",
        truncated: false,
        errorMessage: null,
      };
    }

    if (!hasDeclaredDependencies(pkg)) {
      return {
        status: "skipped",
        packageManager,
        command: null,
        exitCode: 0,
        durationMs: 0,
        stdout: "No dependencies declared in package.json.",
        stderr: "",
        truncated: false,
        errorMessage: null,
      };
    }

    if (!lockfile) {
      return {
        status: "failed",
        packageManager,
        command: null,
        exitCode: null,
        durationMs: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        errorMessage:
          "Cannot perform reproducible dependency installation: no lockfile (package-lock.json, pnpm-lock.yaml, or yarn.lock) found.",
      };
    }

    const args =
      packageManager === "pnpm"
        ? ["install", "--frozen-lockfile"]
        : packageManager === "yarn"
          ? yarnBerry
            ? ["install", "--immutable"]
            : ["install", "--frozen-lockfile"]
          : ["ci", "--include=dev"];

    const commandStr = `${packageManager} ${args.join(" ")}`;
    const run = await this.commandRunner.run({
      bin: packageManager,
      args,
      cwd: workspacePath,
      timeoutMs: this.config.verificationInstallTimeoutMs,
      maxOutputBytes: this.config.verificationMaxOutputBytes,
      restrictNetwork: false,
    });

    const succeeded = !run.timedOut && run.exitCode === 0;
    return {
      status: succeeded ? "passed" : run.timedOut ? "error" : "failed",
      packageManager,
      command: commandStr,
      exitCode: run.exitCode,
      durationMs: run.durationMs,
      stdout: run.stdout,
      stderr: run.stderr,
      truncated: run.truncated,
      errorMessage: succeeded
        ? null
        : run.errorMessage ?? `${commandStr} failed with exit code ${run.exitCode}`,
    };
  }

  private async runTests(
    workspacePath: string,
    packageManager: PackageManager,
    pkg: PackageJsonShape | null,
    depsReady: boolean
  ): Promise<TestExecutionResult> {
    const testScript = pkg?.scripts?.test;
    if (isPlaceholderTestScript(testScript)) {
      return {
        status: "not_configured",
        command: null,
        exitCode: null,
        durationMs: 0,
        passedCount: null,
        failedCount: null,
        totalCount: null,
        stdout: "",
        stderr: "",
        truncated: false,
        errorMessage: "No test script configured in package.json.",
      };
    }

    if (!depsReady) {
      return {
        status: "skipped",
        command: null,
        exitCode: null,
        durationMs: 0,
        passedCount: null,
        failedCount: null,
        totalCount: null,
        stdout: "",
        stderr: "",
        truncated: false,
        errorMessage: "Skipped tests because dependency installation failed.",
      };
    }

    const bin = packageManager === "unknown" ? "npm" : packageManager;
    const args = ["test"];
    const commandStr = `${bin} ${args.join(" ")}`;

    const run = await this.commandRunner.run({
      bin,
      args,
      cwd: workspacePath,
      timeoutMs: this.config.verificationTestTimeoutMs,
      maxOutputBytes: this.config.verificationMaxOutputBytes,
      restrictNetwork: true,
    });

    const counts = parseTestCounts(`${run.stdout}\n${run.stderr}`);
    const passed = !run.timedOut && run.exitCode === 0;

    return {
      status: passed ? "passed" : run.timedOut ? "error" : "failed",
      command: commandStr,
      exitCode: run.exitCode,
      durationMs: run.durationMs,
      passedCount: counts.passedCount,
      failedCount: counts.failedCount,
      totalCount: counts.totalCount,
      stdout: run.stdout,
      stderr: run.stderr,
      truncated: run.truncated,
      errorMessage: passed
        ? null
        : run.errorMessage ?? `${commandStr} failed with exit code ${run.exitCode}`,
    };
  }

  private async runLint(
    workspacePath: string,
    packageManager: PackageManager,
    pkg: PackageJsonShape | null,
    depsReady: boolean
  ): Promise<LintExecutionResult> {
    const lintScript = pkg?.scripts?.lint;
    if (!lintScript || !lintScript.trim()) {
      return {
        status: "not_configured",
        command: null,
        exitCode: null,
        durationMs: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        errorMessage: null,
      };
    }

    if (!depsReady) {
      return {
        status: "skipped",
        command: null,
        exitCode: null,
        durationMs: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        errorMessage: "Skipped lint because dependency installation failed.",
      };
    }

    const bin = packageManager === "unknown" ? "npm" : packageManager;
    const args = ["run", "lint"];
    const commandStr = `${bin} ${args.join(" ")}`;

    const run = await this.commandRunner.run({
      bin,
      args,
      cwd: workspacePath,
      timeoutMs: this.config.verificationLintTimeoutMs,
      maxOutputBytes: this.config.verificationMaxOutputBytes,
      restrictNetwork: true,
    });

    const passed = !run.timedOut && run.exitCode === 0;
    return {
      status: passed ? "passed" : run.timedOut ? "error" : "failed",
      command: commandStr,
      exitCode: run.exitCode,
      durationMs: run.durationMs,
      stdout: run.stdout,
      stderr: run.stderr,
      truncated: run.truncated,
      errorMessage: passed
        ? null
        : run.errorMessage ?? `${commandStr} failed with exit code ${run.exitCode}`,
    };
  }

  async run(options: VerificationRunOptions): Promise<VerificationReport> {
    if (!Number.isSafeInteger(options.prNumber) || options.prNumber <= 0) {
      throw new ValidationError("Invalid prNumber: expected a positive integer");
    }
    if (!options.workspaceId || !/^[a-zA-Z0-9._-]+$/.test(options.workspaceId)) {
      throw new ValidationError("Invalid workspaceId format");
    }

    const releaseLock = acquireVerificationLock(
      this.db,
      options.prNumber,
      options.workspaceId
    );

    try {
      const pr = this.prsRepo.findByPrNumber(options.prNumber);
      if (!pr) {
        throw new NotFoundError(
          `Pull request #${options.prNumber} not found in database`
        );
      }

      if (!this.workspaceManager.resolveExistingWorkspace) {
        throw new ValidationError(
          "Configured WorkspaceManager does not support resolving existing workspaces"
        );
      }

      const workspace = await this.workspaceManager.resolveExistingWorkspace({
        workspaceId: options.workspaceId,
        expectedPrNumber: options.prNumber,
        expectedOwner: pr.owner,
        expectedRepo: pr.repo,
      });

      const diffResult = await this.workspaceManager.collectChanges(
        workspace.workspacePath,
        workspace.originalHeadSha
      );

      const pkg = readPackageJson(workspace.workspacePath);
      const dependencyInstall = await this.installDependencies(
        workspace.workspacePath,
        pkg
      );

      const depsReady =
        dependencyInstall.status === "passed" ||
        dependencyInstall.status === "skipped";

      const testResult = await this.runTests(
        workspace.workspacePath,
        dependencyInstall.packageManager,
        pkg,
        depsReady
      );

      const lintResult = await this.runLint(
        workspace.workspacePath,
        dependencyInstall.packageManager,
        pkg,
        depsReady
      );

      const investigation = this.investigationsRepo.findLatestByPrNumber(
        options.prNumber
      );

      const fixValidation = validateIntendedFix({
        workspaceId: workspace.workspaceId,
        modifiedFiles: diffResult.modifiedFiles,
        diff: diffResult.diff,
        investigation,
      });

      const executionErrors: string[] = [];
      if (dependencyInstall.errorMessage && dependencyInstall.status !== "skipped") {
        executionErrors.push(`dependencyInstall: ${dependencyInstall.errorMessage}`);
      }
      if (testResult.errorMessage && testResult.status !== "not_configured" && testResult.status !== "skipped") {
        executionErrors.push(`testResult: ${testResult.errorMessage}`);
      }
      if (lintResult.errorMessage && lintResult.status !== "not_configured" && lintResult.status !== "skipped") {
        executionErrors.push(`lintResult: ${lintResult.errorMessage}`);
      }

      const overallStatus = computeOverallVerificationStatus({
        hasPackageJson: pkg !== null,
        dependencyInstall,
        testResult,
        lintResult,
        modifiedFilesCount: diffResult.modifiedFiles.length,
      });

      const report: VerificationReport = {
        agent: "verification",
        overallStatus,
        prNumber: options.prNumber,
        workspaceId: workspace.workspaceId,
        originalHeadSha: workspace.originalHeadSha,
        modifiedFiles: diffResult.modifiedFiles,
        diffSummary: diffResult.diffSummary,
        dependencyInstall,
        testResult,
        lintResult,
        fixValidation,
        executionErrors,
        securityLimitations: DEFAULT_SECURITY_LIMITATIONS,
        timestamp: new Date().toISOString(),
      };

      this.verificationsRepo.saveReport(report);
      return report;
    } finally {
      releaseLock();
    }
  }
}

export async function runVerificationAgent(
  options: VerificationRunOptions,
  deps: VerificationDependencies = {}
): Promise<VerificationReport> {
  const agent = new VerificationAgent(deps);
  return agent.run(options);
}
