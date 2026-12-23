import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import { TaskStatusRepository } from "@/db/repositories/task-status";
import { ProviderExecutionError, ValidationError } from "@/lib/errors";
import { GitHubClient } from "@/services/github-client";
import { PullRequestService } from "@/services/pr-service";
import { SyncService } from "@/services/sync-service";
import { WorkflowLogsService } from "@/services/workflow-logs-service";
import { collectInvestigationEvidence } from "./evidence";
import { resolveFailureAnalysisProvider } from "./providers";
import {
  investigationAnalysisSchema,
  type FailureAnalysisProvider,
  type FailureInvestigatorDependencies,
  type FailureInvestigatorReport,
  type FailureInvestigatorRunOptions,
  type InvestigationEvidence,
} from "./types";

export class FailureInvestigatorAgent {
  private readonly config: AppConfig;
  private readonly db: Database.Database;
  private readonly githubClient: GitHubClient;
  private readonly syncService: SyncService;
  private readonly prService: PullRequestService;
  private readonly logsService: WorkflowLogsService;
  private readonly taskStatusRepo: TaskStatusRepository;
  private readonly investigationsRepo: InvestigationsRepository;
  private readonly explicitProvider?: FailureAnalysisProvider;

  constructor(deps: FailureInvestigatorDependencies = {}) {
    this.config = deps.config ?? loadConfig();
    this.db = deps.db ?? getDb(this.config.databasePath);
    this.githubClient = deps.githubClient ?? new GitHubClient(this.config);
    this.syncService =
      deps.syncService ?? new SyncService(this.db, this.githubClient, this.config);
    this.prService = deps.prService ?? new PullRequestService(this.db);
    this.logsService =
      deps.logsService ??
      new WorkflowLogsService(this.db, this.githubClient, this.config);
    this.taskStatusRepo = new TaskStatusRepository(this.db);
    this.investigationsRepo = new InvestigationsRepository(this.db);
    this.explicitProvider = deps.analysisProvider;
  }

  async collectEvidence(prNumber: number): Promise<InvestigationEvidence> {
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new ValidationError("Invalid prNumber: expected a positive integer");
    }

    return collectInvestigationEvidence(prNumber, {
      config: this.config,
      githubClient: this.githubClient,
      syncService: this.syncService,
      prService: this.prService,
      logsService: this.logsService,
    });
  }

  async run(
    options: FailureInvestigatorRunOptions
  ): Promise<FailureInvestigatorReport> {
    const evidence = await this.collectEvidence(options.prNumber);
    const provider =
      this.explicitProvider ?? resolveFailureAnalysisProvider(this.config);

    this.taskStatusRepo.upsertStatus({
      prNumber: options.prNumber,
      taskType: "pr_analysis",
      status: "in_progress",
    });

    try {
      const rawAnalysis = await provider.analyze(evidence);
      const parsed = investigationAnalysisSchema.safeParse(rawAnalysis);
      if (!parsed.success) {
        const details = parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
          .join("; ");
        throw new ProviderExecutionError(
          `Analysis provider '${provider.name}' produced invalid output: ${details}`
        );
      }

      const investigation = parsed.data;
      const report: FailureInvestigatorReport = {
        agent: "failure-investigator",
        status: "completed",
        prNumber: options.prNumber,
        provider: provider.name,
        evidenceSummary: {
          ciStatus: evidence.ci.overallStatus,
          failedChecksCount: evidence.ci.failedChecks.length,
          passedChecksCount: evidence.ci.passedChecks.length,
          changedFilesCount: evidence.changedFiles.length,
          diffTruncated: evidence.diffStats.truncated,
          workflowRunsCount: evidence.workflowRuns.length,
          availableLogsRunsCount: evidence.logsStats.availableLogsRuns,
          logsTruncated: evidence.logsStats.truncated,
        },
        investigation,
        timestamp: new Date().toISOString(),
      };

      this.investigationsRepo.saveReport(report, evidence.pullRequest.headSha);

      this.taskStatusRepo.upsertStatus({
        prNumber: options.prNumber,
        taskType: "pr_analysis",
        status: "completed",
        summary: investigation.rootCause,
        errorMessage: null,
      });

      return report;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failure investigation failed";
      this.taskStatusRepo.upsertStatus({
        prNumber: options.prNumber,
        taskType: "pr_analysis",
        status: "failed",
        errorMessage: message,
      });
      throw error;
    }
  }
}

export async function runFailureInvestigatorAgent(
  options: FailureInvestigatorRunOptions,
  deps: FailureInvestigatorDependencies = {}
): Promise<FailureInvestigatorReport> {
  const agent = new FailureInvestigatorAgent(deps);
  return agent.run(options);
}
