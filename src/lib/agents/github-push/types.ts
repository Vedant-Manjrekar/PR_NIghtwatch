import type { FileWorkflowRunStore } from "@future-agi/omega-core";
import type Database from "better-sqlite3";
import type { AppConfig } from "@/config/env";
import type { WorkspaceManager } from "@/lib/agents/coding-worker/types";
import type { Clock } from "@/lib/recovery/clock";
import type { GitHubClient } from "@/services/github-client";

export interface GitHubPushRunOptions {
  prNumber: number;
  workspaceId: string;
  omegaRunId?: string;
  approvalId?: string;
  commitMessage?: string;
}

export interface GitHubPushReport {
  agent: "github-push";
  status: "completed";
  prNumber: number;
  workspaceId: string;
  headBranch: string;
  baseBranch: string;
  originalHeadSha: string;
  pushedCommitSha: string;
  modifiedFiles: string[];
  commitMessage: string;
  autonomous: boolean;
  omegaRunId: string | null;
  approvalId: string | null;
  approvedBy: string | null;
  executionRecordId: number;
  qualityGateStatus: "passed";
  verificationStatus: "passed";
  timestamp: string;
}

export interface GitHubPushDependencies {
  db?: Database.Database;
  config?: AppConfig;
  githubClient?: GitHubClient;
  workspaceManager?: WorkspaceManager;
  workflowRunStore?: Pick<FileWorkflowRunStore, "get">;
  clock?: Clock;
}
