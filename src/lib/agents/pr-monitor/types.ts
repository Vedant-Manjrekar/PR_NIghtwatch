import type Database from "better-sqlite3";
import type { AppConfig } from "@/config/env";
import type { GitHubClient } from "@/services/github-client";
import type { PullRequestService } from "@/services/pr-service";
import type { SyncService } from "@/services/sync-service";
import type { NormalizedCiStatus } from "@/types/domain";

export type PrMonitorEvent =
  | "new_pr"
  | "head_sha_changed"
  | "ci_failure"
  | "ci_pending"
  | "ci_passing"
  | "ci_neutral"
  | "ci_none";

export interface PrMonitorPrReport {
  number: number;
  title: string;
  overallStatus: NormalizedCiStatus | "none";
  headSha: string;
  headBranch: string;
  baseBranch: string;
  events: PrMonitorEvent[];
}

export interface PrMonitorSummary {
  totalPRs: number;
  failing: number;
  passing: number;
  pending: number;
  newPRs: number;
  updatedPRs: number;
}

export interface PrMonitorReport {
  agent: "pr-monitor";
  status: "completed";
  summary: PrMonitorSummary;
  pullRequests: PrMonitorPrReport[];
  timestamp: string;
}

export interface PrMonitorRunOptions {
  prNumber?: number;
}

export interface PrMonitorDependencies {
  db?: Database.Database;
  config?: AppConfig;
  githubClient?: GitHubClient;
  syncService?: SyncService;
  prService?: PullRequestService;
}
