import type Database from "better-sqlite3";
import type { AppConfig } from "@/config/env";
import type { InvestigationFinding } from "@/lib/agents/failure-investigator/types";
import type { GitHubClient } from "@/services/github-client";
import type { GitHubPullRequest } from "@/types/github";

export interface IsolatedWorkspace {
  workspaceId: string;
  workspacePath: string;
  originalHeadSha: string;
  remoteUrl?: string;
}

export interface WorkspaceDiffResult {
  modifiedFiles: string[];
  diff: string;
  diffTruncated: boolean;
  diffSummary: string;
}

export interface WorkspacePushOptions {
  workspacePath: string;
  targetBranch: string;
  baseBranch: string;
  expectedHeadSha: string;
  commitMessage: string;
  /** Called after the local commit and remote check, immediately before the push. */
  onBeforePush?: (info: {
    localCommitSha: string;
    modifiedFiles: string[];
  }) => Promise<void> | void;
}

export interface WorkspacePushResult {
  targetBranch: string;
  originalHeadSha: string;
  pushedCommitSha: string;
  modifiedFiles: string[];
}

export interface WorkspaceManager {
  createIsolatedPrWorkspace(options: {
    owner: string;
    repo: string;
    prNumber: number;
    findingIndex: number;
    headSha: string;
  }): Promise<IsolatedWorkspace>;
  resolveExistingWorkspace?(options: {
    workspaceId: string;
    expectedPrNumber: number;
    expectedOwner?: string;
    expectedRepo?: string;
  }): Promise<IsolatedWorkspace>;
  collectChanges(
    workspacePath: string,
    originalHeadSha: string
  ): Promise<WorkspaceDiffResult>;
  fetchRemoteBranchHead?(
    workspacePath: string,
    branchName: string
  ): Promise<string>;
  commitAndPushToBranch?(
    options: WorkspacePushOptions
  ): Promise<WorkspacePushResult>;
}

export interface TirionInvocationInput {
  workspacePath: string;
  prompt: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface TirionExecutionResult {
  exitCode: number;
  summary: string;
  stdout: string;
  stderr: string;
  durationMs: number | null;
  sessionId: string | null;
}

export interface TirionAdapter {
  readonly name: "tirion";
  execute(input: TirionInvocationInput): Promise<TirionExecutionResult>;
}

export interface CodingWorkerRunOptions {
  prNumber: number;
  findingIndex: number;
}

export interface CodingWorkerReport {
  agent: "coding-worker";
  status: "completed";
  prNumber: number;
  findingIndex: number;
  findingTitle: string;
  originalHeadSha: string;
  worker: "tirion";
  workspaceId: string;
  modifiedFiles: string[];
  diff: string;
  diffTruncated: boolean;
  diffSummary: string;
  workerSummary: string;
  changesReadyForReview: boolean;
  committed: false;
  pushed: false;
  timestamp: string;
}

export interface CodingWorkerDependencies {
  db?: Database.Database;
  config?: AppConfig;
  githubClient?: GitHubClient;
  workspaceManager?: WorkspaceManager;
  tirionAdapter?: TirionAdapter;
}

export type TirionPromptContext = {
  pr: Pick<
    GitHubPullRequest,
    "number" | "title" | "html_url" | "head" | "base"
  >;
  finding: InvestigationFinding;
  originalHeadSha: string;
};
