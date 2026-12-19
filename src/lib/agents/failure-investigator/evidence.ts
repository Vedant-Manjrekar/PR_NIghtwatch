import type { AppConfig } from "@/config/env";
import { truncateUtf8Head, truncateUtf8Tail } from "@/lib/text";
import type { GitHubClient } from "@/services/github-client";
import type { PullRequestService } from "@/services/pr-service";
import type { SyncService } from "@/services/sync-service";
import type { WorkflowLogsService } from "@/services/workflow-logs-service";
import type { WorkflowRunRecord } from "@/types/domain";
import type { GitHubPullRequestFile } from "@/types/github";
import type {
  InvestigationEvidence,
  InvestigationFileEvidence,
  InvestigationLogFileEvidence,
  InvestigationWorkflowRunEvidence,
} from "./types";

export interface EvidenceCollectorDependencies {
  config: AppConfig;
  githubClient: GitHubClient;
  syncService: SyncService;
  prService: PullRequestService;
  logsService: WorkflowLogsService;
}

function buildFileEvidence(
  files: GitHubPullRequestFile[],
  maxDiffBytes: number,
  maxFilePatchBytes: number
): {
  changedFiles: InvestigationFileEvidence[];
  diffStats: InvestigationEvidence["diffStats"];
} {
  let remainingDiffBytes = maxDiffBytes;
  let filesWithPatches = 0;
  let missingPatches = 0;
  let omittedPatches = 0;
  let anyTruncated = false;
  let totalOriginalPatchBytes = 0;
  let totalStoredPatchBytes = 0;

  const changedFiles: InvestigationFileEvidence[] = files.map((file) => {
    if (!file.patch) {
      missingPatches += 1;
      return {
        filename: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        previousFilename: file.previous_filename ?? null,
        patchStatus: "missing",
        patch: null,
        originalPatchBytes: 0,
        storedPatchBytes: 0,
      };
    }

    const originalBytes = Buffer.byteLength(file.patch, "utf8");
    totalOriginalPatchBytes += originalBytes;

    if (remainingDiffBytes <= 0) {
      omittedPatches += 1;
      anyTruncated = true;
      return {
        filename: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        previousFilename: file.previous_filename ?? null,
        patchStatus: "omitted_size_limit",
        patch: null,
        originalPatchBytes: originalBytes,
        storedPatchBytes: 0,
      };
    }

    const budget = Math.min(maxFilePatchBytes, remainingDiffBytes);
    const truncatedResult = truncateUtf8Head(file.patch, budget);
    remainingDiffBytes = Math.max(0, remainingDiffBytes - truncatedResult.storedBytes);
    totalStoredPatchBytes += truncatedResult.storedBytes;
    filesWithPatches += 1;
    if (truncatedResult.truncated) {
      anyTruncated = true;
    }

    return {
      filename: file.filename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      changes: file.changes,
      previousFilename: file.previous_filename ?? null,
      patchStatus: truncatedResult.truncated ? "truncated" : "available",
      patch: truncatedResult.content,
      originalPatchBytes: originalBytes,
      storedPatchBytes: truncatedResult.storedBytes,
    };
  });

  return {
    changedFiles,
    diffStats: {
      totalFiles: files.length,
      filesWithPatches,
      missingPatches,
      omittedPatches,
      truncated: anyTruncated,
      totalOriginalPatchBytes,
      totalStoredPatchBytes,
    },
  };
}

function prioritizeWorkflowRuns(runs: WorkflowRunRecord[]): WorkflowRunRecord[] {
  const rank = (run: WorkflowRunRecord): number => {
    if (run.normalizedStatus === "failing") return 0;
    if (run.normalizedStatus === "pending") return 1;
    if (run.normalizedStatus === "passing") return 2;
    return 3;
  };
  return [...runs].sort((a, b) => rank(a) - rank(b));
}

async function buildWorkflowLogEvidence(
  runs: WorkflowRunRecord[],
  logsService: WorkflowLogsService,
  maxInvestigationLogBytes: number
): Promise<{
  workflowRuns: InvestigationWorkflowRunEvidence[];
  logsStats: InvestigationEvidence["logsStats"];
}> {
  const orderedRuns = prioritizeWorkflowRuns(runs);
  let remainingLogBudget = maxInvestigationLogBytes;
  let availableLogsRuns = 0;
  let unavailableLogsRuns = 0;
  let anyLogsTruncated = false;
  let totalStoredLogBytes = 0;

  const workflowRuns: InvestigationWorkflowRunEvidence[] = [];

  for (const run of orderedRuns) {
    const resolved = await logsService.getOrFetchLogsForRun(run.githubRunId, {
      refresh: false,
    });

    if (resolved.logsStatus !== "available") {
      unavailableLogsRuns += 1;
      workflowRuns.push({
        githubRunId: resolved.githubRunId,
        name: resolved.name,
        normalizedStatus: resolved.normalizedStatus,
        status: resolved.status,
        conclusion: resolved.conclusion,
        htmlUrl: resolved.htmlUrl,
        logsStatus: resolved.logsStatus,
        logsError: resolved.logsError,
        logsTruncated: resolved.logsTruncated,
        logFiles: [],
      });
      continue;
    }

    availableLogsRuns += 1;
    let runTruncated = resolved.logsTruncated;
    const boundedFiles: InvestigationLogFileEvidence[] = [];

    for (const file of resolved.logsFiles) {
      if (remainingLogBudget <= 0) {
        runTruncated = true;
        anyLogsTruncated = true;
        break;
      }

      const trimmed = truncateUtf8Tail(file.content, remainingLogBudget);
      remainingLogBudget = Math.max(0, remainingLogBudget - trimmed.storedBytes);
      totalStoredLogBytes += trimmed.storedBytes;
      if (trimmed.truncated || file.truncated) {
        runTruncated = true;
        anyLogsTruncated = true;
      }

      boundedFiles.push({
        path: file.path,
        originalBytes: file.originalBytes,
        storedBytes: trimmed.storedBytes,
        truncated: file.truncated || trimmed.truncated,
        content: trimmed.content,
      });
    }

    workflowRuns.push({
      githubRunId: resolved.githubRunId,
      name: resolved.name,
      normalizedStatus: resolved.normalizedStatus,
      status: resolved.status,
      conclusion: resolved.conclusion,
      htmlUrl: resolved.htmlUrl,
      logsStatus: resolved.logsStatus,
      logsError: resolved.logsError,
      logsTruncated: runTruncated,
      logFiles: boundedFiles,
    });
  }

  return {
    workflowRuns,
    logsStats: {
      totalRuns: orderedRuns.length,
      availableLogsRuns,
      unavailableLogsRuns,
      truncated: anyLogsTruncated,
      totalStoredLogBytes,
    },
  };
}

export async function collectInvestigationEvidence(
  prNumber: number,
  deps: EvidenceCollectorDependencies
): Promise<InvestigationEvidence> {
  await deps.syncService.syncPullRequests({
    prNumber,
    includeLogs: false,
  });

  const detail = deps.prService.getPullRequestDetail(prNumber);
  const rawFiles = await deps.githubClient.fetchPullRequestFiles(prNumber);

  const { changedFiles, diffStats } = buildFileEvidence(
    rawFiles,
    deps.config.maxDiffBytes,
    deps.config.maxFilePatchBytes
  );

  const { workflowRuns, logsStats } = await buildWorkflowLogEvidence(
    detail.workflowRuns,
    deps.logsService,
    deps.config.maxInvestigationLogBytes
  );

  const failedChecks = detail.ciChecks.filter((c) => c.normalizedStatus === "failing");
  const passedChecks = detail.ciChecks.filter((c) => c.normalizedStatus === "passing");
  const pendingChecks = detail.ciChecks.filter((c) => c.normalizedStatus === "pending");
  const neutralChecks = detail.ciChecks.filter((c) => c.normalizedStatus === "neutral");

  return {
    pullRequest: {
      number: detail.prNumber,
      title: detail.title,
      description: detail.description,
      author: detail.author,
      headBranch: detail.headBranch,
      baseBranch: detail.baseBranch,
      headSha: detail.headSha,
      url: detail.url,
      state: detail.state,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
    },
    ci: {
      overallStatus: detail.ciSummary.overallStatus,
      summary: detail.ciSummary,
      failedChecks,
      passedChecks,
      pendingChecks,
      neutralChecks,
    },
    changedFiles,
    diffStats,
    workflowRuns,
    logsStats,
  };
}
