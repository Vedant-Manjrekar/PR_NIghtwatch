import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "@/config/env";
import { WorkflowRunsRepository } from "@/db/repositories/workflow-runs";
import { NotFoundError } from "@/lib/errors";
import type { GitHubClient } from "@/services/github-client";
import { extractWorkflowLogsZip } from "@/services/log-extractor";
import type { WorkflowRunRecord } from "@/types/domain";

export interface FetchLogsOptions {
  refresh?: boolean;
}

export class WorkflowLogsService {
  private readonly workflowRunsRepo: WorkflowRunsRepository;

  constructor(
    db: Database.Database,
    private readonly githubClient: GitHubClient,
    private readonly config: AppConfig = loadConfig()
  ) {
    this.workflowRunsRepo = new WorkflowRunsRepository(db);
  }

  async getOrFetchLogsForRun(
    githubRunId: number,
    options: FetchLogsOptions = {}
  ): Promise<WorkflowRunRecord> {
    const existing = this.workflowRunsRepo.findByGithubRunId(githubRunId);
    if (!existing) {
      throw new NotFoundError(`Workflow run ${githubRunId} not found in database`);
    }

    if (!options.refresh && existing.logsStatus !== "not_fetched") {
      return existing;
    }

    const fetchedAt = new Date().toISOString();
    const downloadResult = await this.githubClient.downloadWorkflowRunLogsZip(githubRunId);

    if (downloadResult.outcome !== "ok") {
      const updated = this.workflowRunsRepo.updateLogs(githubRunId, {
        logsStatus: downloadResult.outcome,
        logsFiles: [],
        logsTotalBytes: 0,
        logsTruncated: false,
        logsError: downloadResult.message,
        logsFetchedAt: fetchedAt,
      });
      return updated ?? existing;
    }

    try {
      const extracted = await extractWorkflowLogsZip(downloadResult.buffer, {
        maxExtractedLogBytes: this.config.maxExtractedLogBytes,
        maxLogFileBytes: this.config.maxLogFileBytes,
      });

      const updated = this.workflowRunsRepo.updateLogs(githubRunId, {
        logsStatus: extracted.files.length > 0 ? "available" : "missing",
        logsFiles: extracted.files,
        logsTotalBytes: extracted.totalStoredBytes,
        logsTruncated: extracted.truncated,
        logsError:
          extracted.files.length === 0 ? "Log archive contained no readable text log files" : null,
        logsFetchedAt: fetchedAt,
      });
      return updated ?? existing;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to extract workflow logs ZIP";
      const updated = this.workflowRunsRepo.updateLogs(githubRunId, {
        logsStatus: "error",
        logsFiles: [],
        logsTotalBytes: 0,
        logsTruncated: false,
        logsError: message,
        logsFetchedAt: fetchedAt,
      });
      return updated ?? existing;
    }
  }

  async getOrFetchLogsForPr(
    prNumber: number,
    headSha?: string,
    options: FetchLogsOptions = {}
  ): Promise<WorkflowRunRecord[]> {
    const runs = this.workflowRunsRepo.findByPrNumber(prNumber, headSha);
    const results: WorkflowRunRecord[] = [];

    for (const run of runs) {
      const resolved = await this.getOrFetchLogsForRun(run.githubRunId, options);
      results.push(resolved);
    }

    return results;
  }
}
