import type { FileWorkflowRunStore } from "@future-agi/omega-core";
import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import {
  PushRecordsRepository,
  type PersistedPushApproval,
} from "@/db/repositories/push-records";
import { PushIntentsRepository } from "@/db/repositories/push-intents";
import { TaskStatusRepository } from "@/db/repositories/task-status";
import { systemClock, type Clock } from "@/lib/recovery/clock";
import { createPushIntentKey } from "@/lib/recovery/ids";
import { VerificationsRepository } from "@/db/repositories/verifications";
import type { WorkspaceManager } from "@/lib/agents/coding-worker/types";
import { GitWorkspaceManager } from "@/lib/agents/coding-worker/workspace";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@/lib/errors";
import { GitHubClient } from "@/services/github-client";
import { PullRequestService } from "@/services/pr-service";
import { extractWorkflowApprovalBinding } from "./approval-binding";
import type {
  GitHubPushDependencies,
  GitHubPushReport,
  GitHubPushRunOptions,
} from "./types";

const globalForPushLocks = globalThis as unknown as {
  __prNightwatchPushLocks?: Set<string>;
};

function getPushLockSet(): Set<string> {
  if (!globalForPushLocks.__prNightwatchPushLocks) {
    globalForPushLocks.__prNightwatchPushLocks = new Set<string>();
  }
  return globalForPushLocks.__prNightwatchPushLocks;
}

function acquirePushLock(
  db: Database.Database,
  prNumber: number,
  workspaceId: string
): () => void {
  const locks = getPushLockSet();
  const lockKey = `${db.name || "memory"}:pr:${prNumber}:ws:${workspaceId}`;

  if (locks.has(lockKey)) {
    throw new ConflictError(
      `A GitHub Push job is already running for PR #${prNumber} workspace '${workspaceId}'`
    );
  }

  locks.add(lockKey);
  return () => {
    locks.delete(lockKey);
  };
}

function buildDefaultCommitMessage(prNumber: number, findingTitle?: string): string {
  const suffix = findingTitle?.trim()
    ? `: ${findingTitle.trim().slice(0, 72)}`
    : "";
  return `fix(pr-${prNumber}): apply verified Nightwatch fix${suffix}`;
}

export class GitHubPushAgent {
  private readonly config: AppConfig;
  private readonly db: Database.Database;
  private readonly githubClient: GitHubClient;
  private readonly workspaceManager: WorkspaceManager;
  private readonly prsRepo: PullRequestsRepository;
  private readonly investigationsRepo: InvestigationsRepository;
  private readonly verificationsRepo: VerificationsRepository;
  private readonly pushRecordsRepo: PushRecordsRepository;
  private readonly pushIntentsRepo: PushIntentsRepository;
  private readonly taskStatusRepo: TaskStatusRepository;
  private readonly clock: Clock;
  private readonly prService: PullRequestService;
  private readonly workflowRunStore?: Pick<FileWorkflowRunStore, "get">;

  constructor(deps: GitHubPushDependencies = {}) {
    this.config = deps.config ?? loadConfig();
    this.db = deps.db ?? getDb(this.config.databasePath);
    this.githubClient = deps.githubClient ?? new GitHubClient(this.config);
    this.workspaceManager =
      deps.workspaceManager ?? new GitWorkspaceManager(this.config);
    this.prsRepo = new PullRequestsRepository(this.db);
    this.investigationsRepo = new InvestigationsRepository(this.db);
    this.verificationsRepo = new VerificationsRepository(this.db);
    this.pushRecordsRepo = new PushRecordsRepository(this.db);
    this.pushIntentsRepo = new PushIntentsRepository(this.db);
    this.taskStatusRepo = new TaskStatusRepository(this.db);
    this.clock = deps.clock ?? systemClock;
    this.prService = new PullRequestService(this.db);
    this.workflowRunStore = deps.workflowRunStore;
  }

  private async resolveAuthoritativeApproval(params: {
    prNumber: number;
    workspaceId: string;
    headBranch: string;
    baseBranch: string;
    headSha: string;
    omegaRunId?: string;
    approvalId?: string;
  }): Promise<{
    approvalRecord: PersistedPushApproval | null;
    approvedBy: string | null;
    autonomous: boolean;
  }> {
    if (this.config.allowAutonomousPush) {
      return {
        approvalRecord: null,
        approvedBy: "autonomous-policy",
        autonomous: true,
      };
    }

    const omegaRunId = params.omegaRunId?.trim();
    const approvalId = params.approvalId?.trim();

    if (!omegaRunId || !approvalId) {
      throw new ForbiddenError(
        "Human approval via Omega workflow is required before pushing. Provide omegaRunId and approvalId from an approved Omega run.",
        "APPROVAL_REQUIRED"
      );
    }

    const existingAudit = this.pushRecordsRepo.findApprovalByRunAndId(
      omegaRunId,
      approvalId
    );

    if (existingAudit) {
      if (existingAudit.decision === "rejected") {
        throw new ForbiddenError(
          `Push approval '${approvalId}' was rejected${existingAudit.reason ? `: ${existingAudit.reason}` : "."}`,
          "APPROVAL_REJECTED"
        );
      }
      if (existingAudit.decision !== "approved") {
        throw new ForbiddenError(
          `Push approval '${approvalId}' is not approved.`,
          "APPROVAL_REQUIRED"
        );
      }
      if (existingAudit.prNumber !== params.prNumber) {
        throw new ForbiddenError(
          `Approval '${approvalId}' belongs to PR #${existingAudit.prNumber}, not PR #${params.prNumber}.`,
          "APPROVAL_MISMATCH"
        );
      }
      if (!existingAudit.workspaceId?.trim()) {
        throw new ForbiddenError(
          `Approval '${approvalId}' is missing required workspace_id binding.`,
          "APPROVAL_MISMATCH"
        );
      }
      if (existingAudit.workspaceId !== params.workspaceId) {
        throw new ForbiddenError(
          `Approval '${approvalId}' belongs to workspace '${existingAudit.workspaceId}', not '${params.workspaceId}'.`,
          "APPROVAL_MISMATCH"
        );
      }
      if (!existingAudit.headBranch?.trim()) {
        throw new ForbiddenError(
          `Approval '${approvalId}' is missing required head_branch binding.`,
          "APPROVAL_MISMATCH"
        );
      }
      if (existingAudit.headBranch !== params.headBranch) {
        throw new ForbiddenError(
          `Approval '${approvalId}' was granted for branch '${existingAudit.headBranch}', not '${params.headBranch}'.`,
          "APPROVAL_MISMATCH"
        );
      }
      if (!existingAudit.baseBranch?.trim()) {
        throw new ForbiddenError(
          `Approval '${approvalId}' is missing required base_branch binding.`,
          "APPROVAL_MISMATCH"
        );
      }
      if (existingAudit.baseBranch !== params.baseBranch) {
        throw new ForbiddenError(
          `Approval '${approvalId}' was granted for base branch '${existingAudit.baseBranch}', not '${params.baseBranch}'.`,
          "APPROVAL_MISMATCH"
        );
      }
      if (!existingAudit.headSha?.trim()) {
        throw new ForbiddenError(
          `Approval '${approvalId}' is missing required head_sha binding.`,
          "APPROVAL_MISMATCH"
        );
      }
      if (existingAudit.headSha !== params.headSha) {
        throw new ForbiddenError(
          `Approval '${approvalId}' was granted for SHA ${existingAudit.headSha}, not current SHA ${params.headSha}.`,
          "APPROVAL_STALE"
        );
      }
      return {
        approvalRecord: existingAudit,
        approvedBy: existingAudit.approvedBy,
        autonomous: false,
      };
    }

    // Fallback: inspect Omega's FileWorkflowRunStore directly for a resumed/approved run
    let runStore = this.workflowRunStore;
    if (!runStore) {
      const { FileWorkflowRunStore } = await import("@future-agi/omega-core");
      runStore = new FileWorkflowRunStore(this.config.omegaRunStorePath);
    }
    const storedRun = await runStore.get(omegaRunId);
    if (!storedRun) {
      throw new ForbiddenError(
        `Omega run '${omegaRunId}' was not found; cannot verify human approval.`,
        "APPROVAL_REQUIRED"
      );
    }

    if (storedRun.run.id !== omegaRunId) {
      throw new ForbiddenError(
        `Omega run record '${storedRun.run.id}' does not match requested run '${omegaRunId}'.`,
        "APPROVAL_MISMATCH"
      );
    }

    const runPrNumber =
      typeof storedRun.input?.input === "object" &&
      storedRun.input.input !== null &&
      !Array.isArray(storedRun.input.input)
        ? (storedRun.input.input as Record<string, unknown>).prNumber
        : undefined;

    if (runPrNumber !== params.prNumber) {
      throw new ForbiddenError(
        `Omega run '${omegaRunId}' does not match PR #${params.prNumber}.`,
        "APPROVAL_MISMATCH"
      );
    }

    const approvalStep = storedRun.run.steps.find(
      (step) =>
        step.kind === "approval" &&
        (step.nodeId === approvalId ||
          (typeof step.output === "object" &&
            step.output !== null &&
            !Array.isArray(step.output) &&
            (step.output as Record<string, unknown>).approvalId === approvalId))
    );

    const stepOutput =
      approvalStep &&
      typeof approvalStep.output === "object" &&
      approvalStep.output !== null &&
      !Array.isArray(approvalStep.output)
        ? (approvalStep.output as Record<string, unknown>)
        : undefined;

    if (stepOutput && stepOutput.approved === false) {
      throw new ForbiddenError(
        `Push approval '${approvalId}' was rejected in Omega run '${omegaRunId}'.`,
        "APPROVAL_REJECTED"
      );
    }

    if (!stepOutput || stepOutput.approved !== true) {
      throw new ForbiddenError(
        `Omega run '${omegaRunId}' does not have an approved '${approvalId}' decision.`,
        "APPROVAL_REQUIRED"
      );
    }

    const bindingResult = extractWorkflowApprovalBinding(
      storedRun.run.steps,
      params.prNumber
    );
    if (!bindingResult.ok) {
      const detail =
        bindingResult.mismatch ??
        `missing required binding fields (${bindingResult.missing.join(", ")})`;
      throw new ForbiddenError(
        `Omega run '${omegaRunId}' approval '${approvalId}' has invalid binding: ${detail}`,
        "APPROVAL_MISMATCH"
      );
    }

    const { binding } = bindingResult;
    if (binding.workspaceId !== params.workspaceId) {
      throw new ForbiddenError(
        `Approval '${approvalId}' belongs to workspace '${binding.workspaceId}', not '${params.workspaceId}'.`,
        "APPROVAL_MISMATCH"
      );
    }
    if (binding.headBranch !== params.headBranch) {
      throw new ForbiddenError(
        `Approval '${approvalId}' was granted for branch '${binding.headBranch}', not '${params.headBranch}'.`,
        "APPROVAL_MISMATCH"
      );
    }
    if (binding.baseBranch !== params.baseBranch) {
      throw new ForbiddenError(
        `Approval '${approvalId}' was granted for base branch '${binding.baseBranch}', not '${params.baseBranch}'.`,
        "APPROVAL_MISMATCH"
      );
    }
    if (binding.headSha !== params.headSha) {
      throw new ForbiddenError(
        `Approval '${approvalId}' was granted for SHA ${binding.headSha}, not current SHA ${params.headSha}.`,
        "APPROVAL_STALE"
      );
    }

    const approvedBy =
      typeof stepOutput.approvedBy === "string"
        ? stepOutput.approvedBy
        : null;
    const reason =
      typeof stepOutput.reason === "string" ? stepOutput.reason : null;
    const record = this.pushRecordsRepo.recordApproval({
      omegaRunId,
      approvalId,
      prNumber: params.prNumber,
      workspaceId: binding.workspaceId,
      headBranch: binding.headBranch,
      baseBranch: binding.baseBranch,
      headSha: binding.headSha,
      decision: "approved",
      approvedBy,
      reason,
    });
    return {
      approvalRecord: record,
      approvedBy: record.approvedBy,
      autonomous: false,
    };
  }

  async run(options: GitHubPushRunOptions): Promise<GitHubPushReport> {
    if (!Number.isSafeInteger(options.prNumber) || options.prNumber <= 0) {
      throw new ValidationError("Invalid prNumber: expected a positive integer");
    }
    if (!options.workspaceId || !options.workspaceId.trim()) {
      throw new ValidationError("workspaceId is required");
    }
    if (
      !this.workspaceManager.resolveExistingWorkspace ||
      !this.workspaceManager.commitAndPushToBranch
    ) {
      throw new AppError(
        "WorkspaceManager does not support push operations",
        500,
        "WORKSPACE_PUSH_UNSUPPORTED"
      );
    }

    const releaseLock = acquirePushLock(
      this.db,
      options.prNumber,
      options.workspaceId
    );

    try {
      const prRecord = this.prsRepo.findByPrNumber(options.prNumber);
      if (!prRecord) {
        throw new NotFoundError(
          `Pull request #${options.prNumber} not found in database. Run PR Monitor first.`
        );
      }

      const ghPr = await this.githubClient.fetchPullRequest(options.prNumber);
      if (ghPr.state.toLowerCase() !== "open") {
        throw new ConflictError(
          `Pull request #${options.prNumber} is '${ghPr.state}', not open. Refusing to push.`
        );
      }

      const headBranch = ghPr.head.ref.trim();
      const baseBranch = ghPr.base.ref.trim();
      if (!headBranch || !baseBranch) {
        throw new ValidationError(
          `Pull request #${options.prNumber} is missing head or base branch metadata`
        );
      }
      if (headBranch === baseBranch) {
        throw new ValidationError(
          `Refusing to push: PR #${options.prNumber} head branch equals base branch '${baseBranch}'`
        );
      }

      const expectedRepoSlug =
        `${this.config.githubOwner}/${this.config.githubRepo}`.toLowerCase();
      if (
        ghPr.head.repo?.full_name &&
        ghPr.head.repo.full_name.toLowerCase() !== expectedRepoSlug
      ) {
        throw new ForbiddenError(
          `Refusing to push to cross-repository fork '${ghPr.head.repo.full_name}'`,
          "FORK_PUSH_FORBIDDEN"
        );
      }

      const workspace = await this.workspaceManager.resolveExistingWorkspace({
        workspaceId: options.workspaceId,
        expectedPrNumber: options.prNumber,
        expectedOwner: this.config.githubOwner,
        expectedRepo: this.config.githubRepo,
      });

      let pushIntentKey: string | null = null;
      const auditFailure = (
        status: "rejected" | "failed",
        errorMessage: string,
        approvalRecordId: number | null = null,
        modifiedFiles: string[] = []
      ) => {
        this.pushRecordsRepo.recordExecution({
          prNumber: options.prNumber,
          workspaceId: workspace.workspaceId,
          omegaRunId: options.omegaRunId ?? null,
          approvalRecordId,
          headBranch,
          baseBranch,
          originalHeadSha: workspace.originalHeadSha,
          status,
          autonomous: this.config.allowAutonomousPush,
          modifiedFiles,
          errorMessage,
          intentKey: pushIntentKey ?? undefined,
        });
      };

      if (workspace.originalHeadSha !== ghPr.head.sha) {
        const msg = `Workspace head SHA (${workspace.originalHeadSha}) does not match current PR #${options.prNumber} head SHA (${ghPr.head.sha}).`;
        auditFailure("rejected", msg);
        throw new ConflictError(msg, {
          code: "STALE_WORKSPACE",
          workspaceHeadSha: workspace.originalHeadSha,
          prHeadSha: ghPr.head.sha,
        });
      }

      const changes = await this.workspaceManager.collectChanges(
        workspace.workspacePath,
        workspace.originalHeadSha
      );
      if (changes.modifiedFiles.length === 0) {
        const msg = "Workspace has no modified files to push.";
        auditFailure("rejected", msg);
        throw new ValidationError(msg);
      }

      // Eligibility 1: Investigation must exist and match originalHeadSha
      const investigation = this.investigationsRepo.findLatestByPrNumber(
        options.prNumber
      );
      if (!investigation) {
        const msg = `No investigation report found for PR #${options.prNumber}.`;
        auditFailure("rejected", msg, null, changes.modifiedFiles);
        throw new NotFoundError(msg);
      }
      if (investigation.headSha !== workspace.originalHeadSha) {
        const msg = `Investigation head SHA (${investigation.headSha}) does not match workspace SHA (${workspace.originalHeadSha}).`;
        auditFailure("rejected", msg, null, changes.modifiedFiles);
        throw new ConflictError(msg, { code: "STALE_INVESTIGATION" });
      }

      // Eligibility 2: Verification must exist, match originalHeadSha, and have passed
      const verification =
        this.verificationsRepo.findLatestByPrAndWorkspace(
          options.prNumber,
          workspace.workspaceId
        );
      if (!verification) {
        const msg = `No verification report found for PR #${options.prNumber} workspace '${workspace.workspaceId}'.`;
        auditFailure("rejected", msg, null, changes.modifiedFiles);
        throw new NotFoundError(msg);
      }
      if (verification.headSha !== workspace.originalHeadSha) {
        const msg = `Verification head SHA (${verification.headSha}) does not match workspace SHA (${workspace.originalHeadSha}).`;
        auditFailure("rejected", msg, null, changes.modifiedFiles);
        throw new ConflictError(msg, { code: "STALE_VERIFICATION" });
      }
      if (verification.overallStatus !== "passed") {
        const msg = `Verification status is '${verification.overallStatus}'; only 'passed' workspaces may be pushed.`;
        auditFailure("rejected", msg, null, changes.modifiedFiles);
        throw new ConflictError(msg, {
          code: "VERIFICATION_NOT_PASSED",
          overallStatus: verification.overallStatus,
        });
      }

      // Eligibility 3: SonarQube Quality Gate must pass for originalHeadSha
      const qualityGate = this.prService.evaluateQualityGate(
        options.prNumber,
        workspace.originalHeadSha
      );
      if (!qualityGate.passed || qualityGate.status !== "passed") {
        const msg = `SonarQube Quality Gate did not pass (${qualityGate.status}): ${qualityGate.reason}`;
        auditFailure("rejected", msg, null, changes.modifiedFiles);
        throw new ConflictError(msg, {
          code: "QUALITY_GATE_NOT_PASSED",
          gateStatus: qualityGate.status,
        });
      }

      // Approval Gate: Authoritative Omega approval (or explicit ALLOW_AUTONOMOUS_PUSH=true)
      let approvalInfo: Awaited<
        ReturnType<GitHubPushAgent["resolveAuthoritativeApproval"]>
      >;
      try {
        approvalInfo = await this.resolveAuthoritativeApproval({
          prNumber: options.prNumber,
          workspaceId: workspace.workspaceId,
          headBranch,
          baseBranch,
          headSha: workspace.originalHeadSha,
          omegaRunId: options.omegaRunId,
          approvalId: options.approvalId,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        auditFailure("rejected", msg, null, changes.modifiedFiles);
        throw error;
      }

      const commitMessage =
        options.commitMessage?.trim() ||
        buildDefaultCommitMessage(
          options.prNumber,
          investigation.findings[0]?.title
        );

      pushIntentKey = createPushIntentKey({
        omegaRunId: options.omegaRunId,
        approvalId: approvalInfo.approvalRecord?.approvalId ?? options.approvalId,
        prNumber: options.prNumber,
        workspaceId: workspace.workspaceId,
        originalHeadSha: workspace.originalHeadSha,
      });
      const intent = this.pushIntentsRepo.createIfMissing({
        intentKey: pushIntentKey,
        omegaRunId: options.omegaRunId ?? null,
        approvalId: approvalInfo.approvalRecord?.approvalId ?? options.approvalId ?? null,
        approvalRecordId: approvalInfo.approvalRecord?.id ?? null,
        prNumber: options.prNumber,
        workspaceId: workspace.workspaceId,
        headBranch,
        baseBranch,
        originalHeadSha: workspace.originalHeadSha,
        commitMessage,
        modifiedFiles: changes.modifiedFiles,
        autonomous: approvalInfo.autonomous,
        now: this.clock.now(),
      });

      if (intent.status === "pushed") {
        const existing = this.pushRecordsRepo.findExecutionByIntentKey(intent.intentKey);
        if (existing?.status === "pushed") {
          const existingSha =
            existing.pushedCommitSha ??
            intent.localCommitSha ??
            intent.observedRemoteHeadSha;
          if (!existingSha) {
            throw new ConflictError(
              `Push intent '${intent.intentKey}' is marked pushed but has no observed commit SHA`,
              { code: "PUSH_INTENT_INCOMPLETE" }
            );
          }
          this.taskStatusRepo.upsertStatus({
            prNumber: options.prNumber,
            taskType: "github_push",
            status: "completed",
            summary: `Pushed commit ${existingSha.slice(0, 7)} previously (idempotent replay)`,
          });
          return {
            agent: "github-push",
            status: "completed",
            prNumber: options.prNumber,
            workspaceId: workspace.workspaceId,
            headBranch,
            baseBranch,
            originalHeadSha: workspace.originalHeadSha,
            pushedCommitSha: existingSha,
            modifiedFiles: existing.modifiedFiles,
            commitMessage: existing.commitMessage ?? commitMessage,
            autonomous: existing.autonomous,
            omegaRunId: options.omegaRunId ?? null,
            approvalId: options.approvalId ?? approvalInfo.approvalRecord?.approvalId ?? null,
            approvedBy: approvalInfo.approvedBy,
            executionRecordId: existing.id,
            qualityGateStatus: "passed",
            verificationStatus: "passed",
            timestamp: this.clock.now(),
          };
        }
      }

      if (intent.status === "manual_review" || intent.status === "failed") {
        throw new ConflictError(
          `Push intent '${intent.intentKey}' requires manual reconciliation: ${intent.errorMessage ?? intent.status}`,
          { code: "PUSH_INTENT_REQUIRES_MANUAL_REVIEW" }
        );
      }

      let pushResult;
      try {
        pushResult = await this.workspaceManager.commitAndPushToBranch({
          workspacePath: workspace.workspacePath,
          targetBranch: headBranch,
          baseBranch,
          expectedHeadSha: workspace.originalHeadSha,
          commitMessage,
          onBeforePush: ({ localCommitSha }) => {
            this.pushIntentsRepo.recordLocalCommit(intent.intentKey, localCommitSha);
          },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.pushIntentsRepo.markRequiresManualReview({
          intentKey: intent.intentKey,
          reason: msg,
          status: error instanceof ConflictError ? "manual_review" : "failed",
          resolvedAt: this.clock.now(),
        });
        auditFailure(
          error instanceof ConflictError || error instanceof ValidationError
            ? "rejected"
            : "failed",
          msg,
          approvalInfo.approvalRecord?.id ?? null,
          changes.modifiedFiles
        );
        throw error;
      }

      const executionRecord = this.pushRecordsRepo.recordExecution({
        prNumber: options.prNumber,
        workspaceId: workspace.workspaceId,
        omegaRunId: options.omegaRunId ?? null,
        approvalRecordId: approvalInfo.approvalRecord?.id ?? null,
        headBranch: pushResult.targetBranch,
        baseBranch,
        originalHeadSha: pushResult.originalHeadSha,
        pushedCommitSha: pushResult.pushedCommitSha,
        status: "pushed",
        autonomous: approvalInfo.autonomous,
        commitMessage,
        modifiedFiles: pushResult.modifiedFiles,
        intentKey: intent.intentKey,
      });
      this.pushIntentsRepo.markPushed({
        intentKey: intent.intentKey,
        observedRemoteHeadSha: pushResult.pushedCommitSha,
        resolvedAt: this.clock.now(),
      });

      this.taskStatusRepo.upsertStatus({
        prNumber: options.prNumber,
        taskType: "github_push",
        status: "completed",
        summary: `Pushed commit ${pushResult.pushedCommitSha.slice(0, 7)} to ${pushResult.targetBranch}`,
      });

      return {
        agent: "github-push",
        status: "completed",
        prNumber: options.prNumber,
        workspaceId: workspace.workspaceId,
        headBranch: pushResult.targetBranch,
        baseBranch,
        originalHeadSha: pushResult.originalHeadSha,
        pushedCommitSha: pushResult.pushedCommitSha,
        modifiedFiles: pushResult.modifiedFiles,
        commitMessage,
        autonomous: approvalInfo.autonomous,
        omegaRunId: options.omegaRunId ?? null,
        approvalId: options.approvalId ?? null,
        approvedBy: approvalInfo.approvedBy,
        executionRecordId: executionRecord.id,
        qualityGateStatus: "passed",
        verificationStatus: "passed",
        timestamp: new Date().toISOString(),
      };
    } finally {
      releaseLock();
    }
  }
}

export async function runGitHubPushAgent(
  options: GitHubPushRunOptions,
  deps: GitHubPushDependencies = {}
): Promise<GitHubPushReport> {
  const agent = new GitHubPushAgent(deps);
  return agent.run(options);
}
