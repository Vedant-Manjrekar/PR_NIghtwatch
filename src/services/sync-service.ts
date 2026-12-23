import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "@/config/env";
import { CiChecksRepository } from "@/db/repositories/ci-checks";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { TaskStatusRepository } from "@/db/repositories/task-status";
import { WorkflowRunsRepository } from "@/db/repositories/workflow-runs";
import { classifyCheckKind, normalizeGitHubStatus } from "@/lib/ci-status";
import type { GitHubClient } from "@/services/github-client";
import { WorkflowLogsService } from "@/services/workflow-logs-service";
import type { PullRequestRecord } from "@/types/domain";
import type { GitHubCheckRun, GitHubPullRequest, GitHubWorkflowRun } from "@/types/github";

export interface SyncOptions {
  prNumber?: number;
  includeLogs?: boolean;
}

export interface SyncedPrSummary {
  prNumber: number;
  headSha: string;
  checksCount: number;
  workflowRunsCount: number;
  logsFetchedCount: number;
}

export interface SyncResult {
  repository: string;
  syncedAt: string;
  syncedCount: number;
  closedMarkedCount: number;
  pullRequests: SyncedPrSummary[];
}

export class SyncService {
  private readonly prsRepo: PullRequestsRepository;
  private readonly checksRepo: CiChecksRepository;
  private readonly workflowRunsRepo: WorkflowRunsRepository;
  private readonly taskStatusRepo: TaskStatusRepository;
  private readonly logsService: WorkflowLogsService;

  constructor(
    private readonly db: Database.Database,
    private readonly githubClient: GitHubClient,
    private readonly config: AppConfig = loadConfig()
  ) {
    this.prsRepo = new PullRequestsRepository(db);
    this.checksRepo = new CiChecksRepository(db);
    this.workflowRunsRepo = new WorkflowRunsRepository(db);
    this.taskStatusRepo = new TaskStatusRepository(db);
    this.logsService = new WorkflowLogsService(db, githubClient, config);
  }

  private persistSinglePr(
    ghPr: GitHubPullRequest,
    checkRuns: GitHubCheckRun[],
    workflowRuns: GitHubWorkflowRun[],
    syncedAt: string
  ): { record: PullRequestRecord } {
    const runTx = this.db.transaction(() => {
      const { record, headShaChanged } = this.prsRepo.upsert({
        githubPrId: ghPr.id,
        prNumber: ghPr.number,
        owner: this.config.githubOwner,
        repo: this.config.githubRepo,
        title: ghPr.title,
        description: ghPr.body ?? null,
        author: ghPr.user?.login ?? "unknown",
        authorAvatarUrl: ghPr.user?.avatar_url ?? null,
        headBranch: ghPr.head.ref,
        baseBranch: ghPr.base.ref,
        headSha: ghPr.head.sha,
        url: ghPr.html_url,
        state: ghPr.state,
        createdAt: ghPr.created_at,
        updatedAt: ghPr.updated_at,
        syncedAt,
      });

      this.checksRepo.replaceForPrCommit(
        ghPr.number,
        ghPr.head.sha,
        checkRuns.map((check) => {
          const appName = check.app?.name ?? null;
          const appSlug = check.app?.slug ?? null;
          return {
            prNumber: ghPr.number,
            githubCheckId: check.id,
            headSha: check.head_sha || ghPr.head.sha,
            name: check.name,
            appName,
            appSlug,
            checkKind: classifyCheckKind({
              name: check.name,
              appName,
              appSlug,
            }),
            status: check.status,
            conclusion: check.conclusion ?? null,
            normalizedStatus: normalizeGitHubStatus(check.status, check.conclusion),
            detailsUrl: check.details_url ?? null,
            startedAt: check.started_at ?? null,
            completedAt: check.completed_at ?? null,
            syncedAt,
          };
        })
      );

      this.workflowRunsRepo.upsertMany(
        workflowRuns.map((run) => ({
          prNumber: ghPr.number,
          githubRunId: run.id,
          headSha: run.head_sha || ghPr.head.sha,
          name: run.name ?? `Workflow #${run.workflow_id}`,
          workflowId: run.workflow_id ?? null,
          runNumber: run.run_number ?? null,
          runAttempt: run.run_attempt ?? null,
          event: run.event ?? null,
          status: run.status ?? "queued",
          conclusion: run.conclusion ?? null,
          normalizedStatus: normalizeGitHubStatus(run.status, run.conclusion),
          htmlUrl: run.html_url,
          logsUrl: run.logs_url ?? null,
          createdAt: run.created_at,
          updatedAt: run.updated_at,
          syncedAt,
        }))
      );

      this.taskStatusRepo.ensureForPrSync(ghPr.number, headShaChanged, syncedAt);
      return { record };
    });

    return runTx();
  }

  async syncPullRequests(options: SyncOptions = {}): Promise<SyncResult> {
    const syncedAt = new Date().toISOString();
    const targetPrs = options.prNumber
      ? [await this.githubClient.fetchPullRequest(options.prNumber)]
      : await this.githubClient.fetchOpenPullRequests();

    const summaries: SyncedPrSummary[] = [];

    for (const ghPr of targetPrs) {
      const [checkRuns, workflowRuns] = await Promise.all([
        this.githubClient.fetchCheckRunsForCommit(ghPr.head.sha),
        this.githubClient.fetchWorkflowRunsForCommit(ghPr.head.sha),
      ]);

      this.persistSinglePr(ghPr, checkRuns, workflowRuns, syncedAt);

      let logsFetchedCount = 0;
      if (options.includeLogs && workflowRuns.length > 0) {
        const fetchedRuns = await this.logsService.getOrFetchLogsForPr(
          ghPr.number,
          ghPr.head.sha,
          { refresh: false }
        );
        logsFetchedCount = fetchedRuns.filter((r) => r.logsStatus === "available").length;
      }

      summaries.push({
        prNumber: ghPr.number,
        headSha: ghPr.head.sha,
        checksCount: checkRuns.length,
        workflowRunsCount: workflowRuns.length,
        logsFetchedCount,
      });
    }

    let closedMarkedCount = 0;
    if (!options.prNumber) {
      closedMarkedCount = this.prsRepo.markClosedNotInList(
        this.config.githubOwner,
        this.config.githubRepo,
        targetPrs.map((pr) => pr.number),
        syncedAt
      );
    }

    return {
      repository: `${this.config.githubOwner}/${this.config.githubRepo}`,
      syncedAt,
      syncedCount: summaries.length,
      closedMarkedCount,
      pullRequests: summaries,
    };
  }
}
