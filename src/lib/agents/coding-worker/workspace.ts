import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { loadConfig, type AppConfig } from "@/config/env";
import { AppError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { truncateUtf8Head } from "@/lib/text";
import type {
  IsolatedWorkspace,
  WorkspaceDiffResult,
  WorkspaceManager,
  WorkspacePushOptions,
  WorkspacePushResult,
} from "./types";

const execFileAsync = promisify(execFile);

export type ExecFileFn = (
  file: string,
  args: string[],
  options: { cwd?: string; timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv }
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecFile: ExecFileFn = async (file, args, options) => {
  const result = await execFileAsync(file, args, {
    encoding: "utf8",
    ...options,
  });
  return {
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
};

function sanitizeGitError(message: string, token?: string): string {
  if (!token) {
    return message;
  }
  const basicAuth = Buffer.from(`x-access-token:${token}`).toString("base64");
  return message.split(token).join("[REDACTED]").split(basicAuth).join("[REDACTED]");
}

function assertSafeBranchName(branchName: string, label: string): string {
  const trimmed = branchName.trim();
  if (
    !trimmed ||
    trimmed === "HEAD" ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("refs/") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    /[\s~^:?*[\\\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new ValidationError(`Invalid ${label} branch name: '${branchName}'`);
  }
  return trimmed;
}

function isInsufficientGitPermissionsError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("403") ||
    lower.includes("write access to repository not granted") ||
    lower.includes("permission to ") ||
    lower.includes("insufficient permission") ||
    lower.includes("authentication failed") ||
    lower.includes("could not read username")
  );
}

/**
 * Manages isolated temporary Git checkouts for Coding Worker runs.
 *
 * Security note: A separate Git checkout provides workspace isolation
 * (preventing modifications to PR Nightwatch or any original local checkout),
 * NOT an operating-system security sandbox. PR code and diffs are untrusted.
 */
export class GitWorkspaceManager implements WorkspaceManager {
  private readonly config: AppConfig;
  private readonly execFileImpl: ExecFileFn;

  constructor(
    config: AppConfig = loadConfig(),
    execFileImpl: ExecFileFn = defaultExecFile
  ) {
    this.config = config;
    this.execFileImpl = execFileImpl;
  }

  private async runGit(
    args: string[],
    cwd?: string,
    extraHeader?: string
  ): Promise<{ stdout: string; stderr: string }> {
    const finalArgs = extraHeader ? ["-c", extraHeader, ...args] : args;
    try {
      return await this.execFileImpl("git", finalArgs, {
        cwd,
        timeout: 60000,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        },
      });
    } catch (error) {
      const rawMsg =
        error instanceof Error ? error.message : "Git command failed";
      const safeMsg = sanitizeGitError(rawMsg, this.config.githubToken);
      throw new AppError(
        `Isolated workspace git operation failed: ${safeMsg}`,
        502,
        "WORKSPACE_GIT_ERROR"
      );
    }
  }

  async createIsolatedPrWorkspace(options: {
    owner: string;
    repo: string;
    prNumber: number;
    findingIndex: number;
    headSha: string;
  }): Promise<IsolatedWorkspace> {
    fs.mkdirSync(this.config.workspacesDir, { recursive: true });

    const shortId = crypto.randomUUID().slice(0, 8);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const workspaceId = `pr-${options.prNumber}-f${options.findingIndex}-${timestamp}-${shortId}`;
    const workspacePath = path.resolve(this.config.workspacesDir, workspaceId);

    const projectRoot = process.cwd();
    if (
      workspacePath === projectRoot ||
      workspacePath.startsWith(`${projectRoot}${path.sep}`) &&
        !workspacePath.startsWith(`${path.resolve(this.config.workspacesDir)}${path.sep}`)
    ) {
      throw new AppError(
        "Refusing to create Coding Worker workspace outside configured WORKSPACES_DIR",
        500,
        "WORKSPACE_ISOLATION_ERROR"
      );
    }

    const repoUrl = `https://github.com/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}.git`;
    const authHeader = this.config.githubToken
      ? `http.extraHeader=Authorization: Basic ${Buffer.from(
          `x-access-token:${this.config.githubToken}`
        ).toString("base64")}`
      : undefined;

    fs.mkdirSync(workspacePath, { recursive: true });

    await this.runGit(["init"], workspacePath);
    await this.runGit(["remote", "add", "origin", repoUrl], workspacePath);

    // Fetch exact PR head revision; fall back to refs/pull/<number>/head if SHA fetch is disallowed.
    try {
      await this.runGit(
        ["fetch", "--depth", "1", "origin", options.headSha],
        workspacePath,
        authHeader
      );
    } catch {
      await this.runGit(
        ["fetch", "--depth", "1", "origin", `refs/pull/${options.prNumber}/head`],
        workspacePath,
        authHeader
      );
    }

    await this.runGit(["checkout", "--detach", options.headSha], workspacePath);

    const { stdout: actualHead } = await this.runGit(
      ["rev-parse", "HEAD"],
      workspacePath
    );
    const resolvedHeadSha = actualHead.trim();
    if (resolvedHeadSha !== options.headSha) {
      throw new AppError(
        `Checked-out workspace SHA (${resolvedHeadSha}) does not match expected PR head SHA (${options.headSha})`,
        409,
        "STALE_FINDING"
      );
    }

    return {
      workspaceId,
      workspacePath,
      originalHeadSha: resolvedHeadSha,
    };
  }

  async resolveExistingWorkspace(options: {
    workspaceId: string;
    expectedPrNumber: number;
    expectedOwner?: string;
    expectedRepo?: string;
  }): Promise<IsolatedWorkspace> {
    if (!/^[a-zA-Z0-9._-]+$/.test(options.workspaceId)) {
      throw new ValidationError("Invalid workspaceId format");
    }

    const expectedPrefix = `pr-${options.expectedPrNumber}-`;
    if (!options.workspaceId.startsWith(expectedPrefix)) {
      throw new ValidationError(
        `Workspace '${options.workspaceId}' does not belong to PR #${options.expectedPrNumber}`
      );
    }

    const baseDir = path.resolve(this.config.workspacesDir);
    const workspacePath = path.resolve(baseDir, options.workspaceId);

    if (
      workspacePath === baseDir ||
      !workspacePath.startsWith(`${baseDir}${path.sep}`)
    ) {
      throw new ValidationError(
        "Workspace path resolves outside configured WORKSPACES_DIR"
      );
    }

    if (!fs.existsSync(workspacePath) || !fs.statSync(workspacePath).isDirectory()) {
      throw new NotFoundError(
        `Workspace '${options.workspaceId}' was not found`
      );
    }

    if (!fs.existsSync(path.join(workspacePath, ".git"))) {
      throw new ValidationError(
        `Workspace '${options.workspaceId}' is not a valid Git checkout`
      );
    }

    const { stdout: headOut } = await this.runGit(
      ["rev-parse", "HEAD"],
      workspacePath
    );
    const originalHeadSha = headOut.trim();
    if (!originalHeadSha) {
      throw new ValidationError(
        `Unable to determine HEAD SHA for workspace '${options.workspaceId}'`
      );
    }

    let remoteUrl = "";
    try {
      const { stdout: remoteOut } = await this.runGit(
        ["remote", "get-url", "origin"],
        workspacePath
      );
      remoteUrl = remoteOut.trim();
    } catch {
      remoteUrl = "";
    }

    if (options.expectedOwner && options.expectedRepo && remoteUrl) {
      const expectedSlug = `${options.expectedOwner}/${options.expectedRepo}`.toLowerCase();
      if (!remoteUrl.toLowerCase().includes(expectedSlug)) {
        throw new ValidationError(
          `Workspace '${options.workspaceId}' remote (${remoteUrl}) does not match repository ${options.expectedOwner}/${options.expectedRepo}`
        );
      }
    }

    return {
      workspaceId: options.workspaceId,
      workspacePath,
      originalHeadSha,
      remoteUrl: remoteUrl || undefined,
    };
  }

  async collectChanges(
    workspacePath: string,
    originalHeadSha: string
  ): Promise<WorkspaceDiffResult> {
    const { stdout: statusOut } = await this.runGit(
      ["status", "--porcelain"],
      workspacePath
    );

    const modifiedSet = new Set<string>();
    for (const line of statusOut.split("\n")) {
      if (!line.trim()) continue;
      const entry = line.slice(3).trim();
      const target = entry.includes(" -> ")
        ? entry.split(" -> ").pop()!.trim()
        : entry;
      if (target) {
        modifiedSet.add(target);
      }
    }

    const modifiedFiles = Array.from(modifiedSet).sort((a, b) =>
      a.localeCompare(b)
    );

    const { stdout: rawDiff } = await this.runGit(
      ["diff", originalHeadSha],
      workspacePath
    );
    const { stdout: statOut } = await this.runGit(
      ["diff", "--stat", originalHeadSha],
      workspacePath
    );

    const boundedDiff = truncateUtf8Head(rawDiff, this.config.maxDiffBytes);
    const diffSummary =
      modifiedFiles.length === 0
        ? "No files were modified in the workspace."
        : statOut.trim() || `${modifiedFiles.length} file(s) modified.`;

    return {
      modifiedFiles,
      diff: boundedDiff.content,
      diffTruncated: boundedDiff.truncated,
      diffSummary,
    };
  }

  private buildAuthHeader(): string | undefined {
    return this.config.githubToken
      ? `http.extraHeader=Authorization: Basic ${Buffer.from(
          `x-access-token:${this.config.githubToken}`
        ).toString("base64")}`
      : undefined;
  }

  async fetchRemoteBranchHead(
    workspacePath: string,
    branchName: string
  ): Promise<string> {
    const safeBranch = assertSafeBranchName(branchName, "target");
    const remoteRef = `refs/remotes/origin/${safeBranch}`;

    await this.runGit(
      [
        "fetch",
        "--depth",
        "1",
        "origin",
        `refs/heads/${safeBranch}:${remoteRef}`,
      ],
      workspacePath,
      this.buildAuthHeader()
    );

    const { stdout } = await this.runGit(["rev-parse", remoteRef], workspacePath);
    const sha = stdout.trim();
    if (!sha) {
      throw new AppError(
        `Unable to resolve remote SHA for branch '${safeBranch}'`,
        502,
        "WORKSPACE_GIT_ERROR"
      );
    }
    return sha;
  }

  async commitAndPushToBranch(
    options: WorkspacePushOptions
  ): Promise<WorkspacePushResult> {
    const targetBranch = assertSafeBranchName(options.targetBranch, "target");
    const baseBranch = assertSafeBranchName(options.baseBranch, "base");

    if (targetBranch === baseBranch) {
      throw new ValidationError(
        `Refusing to push to base branch '${baseBranch}'`
      );
    }

    if (!this.config.githubToken) {
      throw new AppError(
        "GITHUB_TOKEN is required to push changes. A token with Contents: Read and write permission is required for live pushes.",
        403,
        "GITHUB_TOKEN_MISSING"
      );
    }

    const { stdout: localHeadOut } = await this.runGit(
      ["rev-parse", "HEAD"],
      options.workspacePath
    );
    const localHeadSha = localHeadOut.trim();
    if (localHeadSha !== options.expectedHeadSha) {
      throw new ConflictError(
        `Workspace HEAD (${localHeadSha}) does not match expected original head SHA (${options.expectedHeadSha})`,
        {
          localHeadSha,
          expectedHeadSha: options.expectedHeadSha,
        }
      );
    }

    const changes = await this.collectChanges(
      options.workspacePath,
      options.expectedHeadSha
    );
    if (changes.modifiedFiles.length === 0) {
      throw new ValidationError(
        "Workspace has no modified files to commit and push"
      );
    }

    const remoteBranchSha = await this.fetchRemoteBranchHead(
      options.workspacePath,
      targetBranch
    );
    if (remoteBranchSha !== options.expectedHeadSha) {
      throw new ConflictError(
        `Remote branch '${targetBranch}' moved from ${options.expectedHeadSha} to ${remoteBranchSha}. Aborting push.`,
        {
          code: "STALE_BRANCH",
          targetBranch,
          expectedHeadSha: options.expectedHeadSha,
          remoteBranchSha,
        }
      );
    }

    await this.runGit(["add", "-A"], options.workspacePath);
    await this.runGit(
      [
        "-c",
        "user.name=PR Nightwatch",
        "-c",
        "user.email=pr-nightwatch@users.noreply.github.com",
        "commit",
        "-m",
        options.commitMessage,
      ],
      options.workspacePath
    );

    const { stdout: commitOut } = await this.runGit(
      ["rev-parse", "HEAD"],
      options.workspacePath
    );
    const pushedCommitSha = commitOut.trim();

    if (options.onBeforePush) {
      await options.onBeforePush({
        localCommitSha: pushedCommitSha,
        modifiedFiles: changes.modifiedFiles,
      });
    }

    try {
      await this.runGit(
        ["push", "origin", `HEAD:refs/heads/${targetBranch}`],
        options.workspacePath,
        this.buildAuthHeader()
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isInsufficientGitPermissionsError(msg)) {
        throw new AppError(
          "GitHub push rejected due to insufficient repository write permissions. Configure a GITHUB_TOKEN with Contents: Read and write permission.",
          403,
          "GITHUB_INSUFFICIENT_PERMISSIONS"
        );
      }
      throw error;
    }

    return {
      targetBranch,
      originalHeadSha: options.expectedHeadSha,
      pushedCommitSha,
      modifiedFiles: changes.modifiedFiles,
    };
  }
}
