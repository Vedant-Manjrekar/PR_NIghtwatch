import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import {
  ConflictError,
  NotFoundError,
  StaleFindingError,
  ValidationError,
} from "@/lib/errors";
import { GitHubClient } from "@/services/github-client";
import { buildTirionPrompt } from "./prompt";
import { CliTirionAdapter } from "./tirion-adapter";
import type {
  CodingWorkerDependencies,
  CodingWorkerReport,
  CodingWorkerRunOptions,
  TirionAdapter,
  WorkspaceManager,
} from "./types";
import { GitWorkspaceManager } from "./workspace";

const globalForCodingLocks = globalThis as unknown as {
  __prNightwatchCodingWorkerLocks?: Set<string>;
};

function getCodingLockSet(): Set<string> {
  if (!globalForCodingLocks.__prNightwatchCodingWorkerLocks) {
    globalForCodingLocks.__prNightwatchCodingWorkerLocks = new Set<string>();
  }
  return globalForCodingLocks.__prNightwatchCodingWorkerLocks;
}

function acquireCodingLock(
  db: Database.Database,
  prNumber: number,
  findingIndex: number
): () => void {
  const locks = getCodingLockSet();
  const dbKey = db.name || "memory";
  const lockKey = `${dbKey}:pr:${prNumber}:finding:${findingIndex}`;

  if (locks.has(lockKey)) {
    throw new ConflictError(
      `A Coding Worker job is already running for PR #${prNumber} finding #${findingIndex}`
    );
  }

  locks.add(lockKey);
  return () => {
    locks.delete(lockKey);
  };
}

export class CodingWorkerAgent {
  private readonly config: AppConfig;
  private readonly db: Database.Database;
  private readonly githubClient: GitHubClient;
  private readonly investigationsRepo: InvestigationsRepository;
  private readonly workspaceManager: WorkspaceManager;
  private readonly tirionAdapter: TirionAdapter;

  constructor(deps: CodingWorkerDependencies = {}) {
    this.config = deps.config ?? loadConfig();
    this.db = deps.db ?? getDb(this.config.databasePath);
    this.githubClient = deps.githubClient ?? new GitHubClient(this.config);
    this.investigationsRepo = new InvestigationsRepository(this.db);
    this.workspaceManager =
      deps.workspaceManager ?? new GitWorkspaceManager(this.config);
    this.tirionAdapter = deps.tirionAdapter ?? new CliTirionAdapter(this.config);
  }

  async run(options: CodingWorkerRunOptions): Promise<CodingWorkerReport> {
    if (!Number.isSafeInteger(options.prNumber) || options.prNumber <= 0) {
      throw new ValidationError("Invalid prNumber: expected a positive integer");
    }
    if (!Number.isSafeInteger(options.findingIndex) || options.findingIndex < 0) {
      throw new ValidationError(
        "Invalid findingIndex: expected a non-negative integer"
      );
    }

    const releaseLock = acquireCodingLock(
      this.db,
      options.prNumber,
      options.findingIndex
    );

    try {
      const persisted = this.investigationsRepo.findLatestByPrNumber(
        options.prNumber
      );
      if (!persisted) {
        throw new NotFoundError(
          `No persisted investigation report found for PR #${options.prNumber}. Run Failure Investigator first.`
        );
      }

      if (options.findingIndex >= persisted.findings.length) {
        throw new ValidationError(
          `Finding index ${options.findingIndex} is out of range (investigation has ${persisted.findings.length} finding(s))`
        );
      }

      const finding = persisted.findings[options.findingIndex];
      const ghPr = await this.githubClient.fetchPullRequest(options.prNumber);

      if (ghPr.head.sha !== persisted.headSha) {
        throw new StaleFindingError(
          `PR #${options.prNumber} head SHA changed from ${persisted.headSha} to ${ghPr.head.sha} since investigation. Re-run Failure Investigator before invoking Coding Worker.`,
          {
            investigatedHeadSha: persisted.headSha,
            currentHeadSha: ghPr.head.sha,
          }
        );
      }

      const workspace = await this.workspaceManager.createIsolatedPrWorkspace({
        owner: this.config.githubOwner,
        repo: this.config.githubRepo,
        prNumber: options.prNumber,
        findingIndex: options.findingIndex,
        headSha: ghPr.head.sha,
      });

      const prompt = buildTirionPrompt({
        pr: {
          number: ghPr.number,
          title: ghPr.title,
          html_url: ghPr.html_url,
          head: ghPr.head,
          base: ghPr.base,
        },
        finding,
        originalHeadSha: workspace.originalHeadSha,
      });

      const tirionResult = await this.tirionAdapter.execute({
        workspacePath: workspace.workspacePath,
        prompt,
        timeoutMs: this.config.tirionTimeoutMs,
        maxOutputBytes: this.config.tirionMaxOutputBytes,
      });

      const diffResult = await this.workspaceManager.collectChanges(
        workspace.workspacePath,
        workspace.originalHeadSha
      );

      return {
        agent: "coding-worker",
        status: "completed",
        prNumber: options.prNumber,
        findingIndex: options.findingIndex,
        findingTitle: finding.title,
        originalHeadSha: workspace.originalHeadSha,
        worker: "tirion",
        workspaceId: workspace.workspaceId,
        modifiedFiles: diffResult.modifiedFiles,
        diff: diffResult.diff,
        diffTruncated: diffResult.diffTruncated,
        diffSummary: diffResult.diffSummary,
        workerSummary: tirionResult.summary,
        changesReadyForReview: diffResult.modifiedFiles.length > 0,
        committed: false,
        pushed: false,
        timestamp: new Date().toISOString(),
      };
    } finally {
      releaseLock();
    }
  }
}

export async function runCodingWorkerAgent(
  options: CodingWorkerRunOptions,
  deps: CodingWorkerDependencies = {}
): Promise<CodingWorkerReport> {
  const agent = new CodingWorkerAgent(deps);
  return agent.run(options);
}
