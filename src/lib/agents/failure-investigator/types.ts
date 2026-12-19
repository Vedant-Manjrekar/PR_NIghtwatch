import type Database from "better-sqlite3";
import { z } from "zod";
import type { AppConfig } from "@/config/env";
import type { GitHubClient } from "@/services/github-client";
import type { PullRequestService } from "@/services/pr-service";
import type { SyncService } from "@/services/sync-service";
import type { WorkflowLogsService } from "@/services/workflow-logs-service";
import type {
  CiCheckRecord,
  CiSummary,
  LogsFetchStatus,
  NormalizedCiStatus,
} from "@/types/domain";

export type PatchAvailability =
  | "available"
  | "truncated"
  | "missing"
  | "omitted_size_limit";

export interface InvestigationFileEvidence {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  previousFilename: string | null;
  patchStatus: PatchAvailability;
  patch: string | null;
  originalPatchBytes: number;
  storedPatchBytes: number;
}

export interface InvestigationLogFileEvidence {
  path: string;
  originalBytes: number;
  storedBytes: number;
  truncated: boolean;
  content: string;
}

export interface InvestigationWorkflowRunEvidence {
  githubRunId: number;
  name: string;
  normalizedStatus: NormalizedCiStatus;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  logsStatus: LogsFetchStatus;
  logsError: string | null;
  logsTruncated: boolean;
  logFiles: InvestigationLogFileEvidence[];
}

export interface InvestigationEvidence {
  pullRequest: {
    number: number;
    title: string;
    description: string | null;
    author: string;
    headBranch: string;
    baseBranch: string;
    headSha: string;
    url: string;
    state: string;
    createdAt: string;
    updatedAt: string;
  };
  ci: {
    overallStatus: NormalizedCiStatus | "none";
    summary: CiSummary;
    failedChecks: CiCheckRecord[];
    passedChecks: CiCheckRecord[];
    pendingChecks: CiCheckRecord[];
    neutralChecks: CiCheckRecord[];
  };
  changedFiles: InvestigationFileEvidence[];
  diffStats: {
    totalFiles: number;
    filesWithPatches: number;
    missingPatches: number;
    omittedPatches: number;
    truncated: boolean;
    totalOriginalPatchBytes: number;
    totalStoredPatchBytes: number;
  };
  workflowRuns: InvestigationWorkflowRunEvidence[];
  logsStats: {
    totalRuns: number;
    availableLogsRuns: number;
    unavailableLogsRuns: number;
    truncated: boolean;
    totalStoredLogBytes: number;
  };
}

export const investigationFindingSchema = z.object({
  title: z.string().trim().min(1),
  severity: z.enum(["critical", "high", "medium", "low", "info"]),
  category: z.enum(["bug", "security", "ci", "performance", "maintainability"]),
  findingType: z.enum(["confirmed", "hypothesis"]).default("confirmed"),
  file: z.string().trim().min(1).nullable(),
  line: z.number().int().positive().nullable(),
  evidence: z.string().trim().min(1),
  explanation: z.string().trim().min(1),
  suggestedFix: z.string().trim().min(1),
  confidence: z.enum(["high", "medium", "low"]),
});

export const investigationAnalysisSchema = z.object({
  ciStatus: z.enum(["passing", "failing", "pending", "neutral", "none"]),
  rootCause: z.string().trim().min(1),
  findings: z.array(investigationFindingSchema),
  suggestedFixSummary: z.string().trim().min(1),
});

export type InvestigationFinding = z.infer<typeof investigationFindingSchema>;
export type InvestigationAnalysis = z.infer<typeof investigationAnalysisSchema>;

export interface FailureInvestigatorReport {
  agent: "failure-investigator";
  status: "completed";
  prNumber: number;
  provider: string;
  evidenceSummary: {
    ciStatus: NormalizedCiStatus | "none";
    failedChecksCount: number;
    passedChecksCount: number;
    changedFilesCount: number;
    diffTruncated: boolean;
    workflowRunsCount: number;
    availableLogsRunsCount: number;
    logsTruncated: boolean;
  };
  investigation: InvestigationAnalysis;
  timestamp: string;
}

export interface FailureAnalysisProvider {
  readonly name: string;
  analyze(evidence: InvestigationEvidence): Promise<InvestigationAnalysis>;
}

export interface FailureInvestigatorRunOptions {
  prNumber: number;
}

export interface FailureInvestigatorDependencies {
  db?: Database.Database;
  config?: AppConfig;
  githubClient?: GitHubClient;
  syncService?: SyncService;
  prService?: PullRequestService;
  logsService?: WorkflowLogsService;
  analysisProvider?: FailureAnalysisProvider;
}
