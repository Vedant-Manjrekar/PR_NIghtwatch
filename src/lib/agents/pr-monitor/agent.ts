import type Database from "better-sqlite3";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import {
  MonitoringRepository,
  type RecordMonitoringEventInput,
} from "@/db/repositories/monitoring";
import { ConflictError } from "@/lib/errors";
import { GitHubClient } from "@/services/github-client";
import { PullRequestService } from "@/services/pr-service";
import { SyncService } from "@/services/sync-service";
import type { NormalizedCiStatus, PullRequestListItem } from "@/types/domain";
import type {
  PrMonitorDependencies,
  PrMonitorEvent,
  PrMonitorPrReport,
  PrMonitorReport,
  PrMonitorRunOptions,
  PrMonitorSummary,
} from "./types";

interface MonitorLockStore {
  dbInstances: WeakSet<Database.Database>;
  dbPaths: Set<string>;
}

const globalForLocks = globalThis as unknown as {
  __prNightwatchMonitorLocks?: MonitorLockStore;
};

function getLockStore(): MonitorLockStore {
  if (!globalForLocks.__prNightwatchMonitorLocks) {
    globalForLocks.__prNightwatchMonitorLocks = {
      dbInstances: new WeakSet<Database.Database>(),
      dbPaths: new Set<string>(),
    };
  }
  return globalForLocks.__prNightwatchMonitorLocks;
}

function acquireMonitorLock(db: Database.Database): () => void {
  const store = getLockStore();
  const dbPath = db.name && db.name !== ":memory:" ? db.name : null;

  if (store.dbInstances.has(db) || (dbPath !== null && store.dbPaths.has(dbPath))) {
    throw new ConflictError("PR Monitor Agent run is already in progress");
  }

  store.dbInstances.add(db);
  if (dbPath !== null) {
    store.dbPaths.add(dbPath);
  }

  return () => {
    store.dbInstances.delete(db);
    if (dbPath !== null) {
      store.dbPaths.delete(dbPath);
    }
  };
}

function mapStatusToEvent(status: NormalizedCiStatus | "none"): PrMonitorEvent {
  switch (status) {
    case "failing":
      return "ci_failure";
    case "pending":
      return "ci_pending";
    case "passing":
      return "ci_passing";
    case "neutral":
      return "ci_neutral";
    case "none":
      return "ci_none";
  }
}

export class PrMonitorAgent {
  private readonly db: Database.Database;
  private readonly syncService: SyncService;
  private readonly prService: PullRequestService;
  private readonly monitoringRepo: MonitoringRepository;

  constructor(deps: PrMonitorDependencies = {}) {
    const config = deps.config ?? loadConfig();
    this.db = deps.db ?? getDb(config.databasePath);
    const githubClient = deps.githubClient ?? new GitHubClient(config);
    this.syncService = deps.syncService ?? new SyncService(this.db, githubClient, config);
    this.prService = deps.prService ?? new PullRequestService(this.db);
    this.monitoringRepo = new MonitoringRepository(this.db);
  }

  private loadAllOpenPullRequests(prNumber?: number): PullRequestListItem[] {
    if (prNumber !== undefined) {
      const detail = this.prService.getPullRequestDetail(prNumber);
      if (detail.state !== "open") {
        return [];
      }
      return [
        {
          id: detail.id,
          githubPrId: detail.githubPrId,
          prNumber: detail.prNumber,
          owner: detail.owner,
          repo: detail.repo,
          title: detail.title,
          description: detail.description,
          author: detail.author,
          authorAvatarUrl: detail.authorAvatarUrl,
          headBranch: detail.headBranch,
          baseBranch: detail.baseBranch,
          headSha: detail.headSha,
          url: detail.url,
          state: detail.state,
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          syncedAt: detail.syncedAt,
          ciSummary: detail.ciSummary,
          workflowRunsCount: detail.workflowRuns.length,
          taskStatus:
            detail.taskStatuses.find((task) => task.taskType === "pr_analysis") ?? null,
        },
      ];
    }

    const allOpen: PullRequestListItem[] = [];
    const pageSize = 200;
    for (let offset = 0; ; offset += pageSize) {
      const batch = this.prService.listPullRequests({
        state: "open",
        limit: pageSize,
        offset,
      });
      allOpen.push(...batch);
      if (batch.length < pageSize) {
        break;
      }
    }
    return allOpen;
  }

  async run(options: PrMonitorRunOptions = {}): Promise<PrMonitorReport> {
    const releaseLock = acquireMonitorLock(this.db);
    const startedAt = new Date().toISOString();
    const runId = this.monitoringRepo.createRun(startedAt, "pr-monitor");

    try {
      // Snapshot previously monitored head SHAs before sync updates pull_requests.
      const previousHeadShas = this.monitoringRepo.getLatestMonitoredHeadShas();

      await this.syncService.syncPullRequests({
        prNumber: options.prNumber,
        includeLogs: false,
      });

      const openPrs = this.loadAllOpenPullRequests(options.prNumber);
      const completedAt = new Date().toISOString();

      const summary: PrMonitorSummary = {
        totalPRs: openPrs.length,
        failing: 0,
        passing: 0,
        pending: 0,
        newPRs: 0,
        updatedPRs: 0,
      };

      const pullRequests: PrMonitorPrReport[] = [];
      const eventsToPersist: RecordMonitoringEventInput[] = [];

      for (const pr of openPrs) {
        const events: PrMonitorEvent[] = [];
        const previousSha = previousHeadShas.get(pr.prNumber);

        if (previousSha === undefined) {
          events.push("new_pr");
          summary.newPRs += 1;
        } else if (previousSha !== pr.headSha) {
          events.push("head_sha_changed");
          summary.updatedPRs += 1;
        }

        const overallStatus = pr.ciSummary.overallStatus;
        if (overallStatus === "failing") {
          summary.failing += 1;
        } else if (overallStatus === "passing") {
          summary.passing += 1;
        } else if (overallStatus === "pending") {
          summary.pending += 1;
        }

        events.push(mapStatusToEvent(overallStatus));

        for (const eventType of events) {
          eventsToPersist.push({
            prNumber: pr.prNumber,
            headSha: pr.headSha,
            eventType,
            overallStatus,
            runId,
            now: completedAt,
          });
        }

        pullRequests.push({
          number: pr.prNumber,
          title: pr.title,
          overallStatus,
          headSha: pr.headSha,
          headBranch: pr.headBranch,
          baseBranch: pr.baseBranch,
          events,
        });
      }

      const report: PrMonitorReport = {
        agent: "pr-monitor",
        status: "completed",
        summary,
        pullRequests,
        timestamp: completedAt,
      };

      const persistTx = this.db.transaction(() => {
        this.monitoringRepo.recordEventsDeduplicated(eventsToPersist);
        this.monitoringRepo.completeRun(
          runId,
          summary,
          JSON.stringify(report),
          completedAt
        );
      });
      persistTx();

      return report;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "PR Monitor Agent execution failed";
      try {
        this.monitoringRepo.failRun(runId, message, new Date().toISOString());
      } catch {
        // Preserve original error if recording failure state also fails
      }
      throw error;
    } finally {
      releaseLock();
    }
  }
}

export async function runPrMonitorAgent(
  options: PrMonitorRunOptions = {},
  deps: PrMonitorDependencies = {}
): Promise<PrMonitorReport> {
  const agent = new PrMonitorAgent(deps);
  return agent.run(options);
}
