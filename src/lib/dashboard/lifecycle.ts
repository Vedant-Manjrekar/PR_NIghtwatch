import type { PersistedOrchestrationRun } from "@/db/repositories/orchestration-runs";
import type { PersistedPushIntent } from "@/db/repositories/push-intents";
import type {
  PersistedPushApproval,
  PersistedPushExecution,
} from "@/db/repositories/push-records";
import {
  summarizeDetailedCiChecks,
  type DetailedCiOverallStatus,
  type DetailedCiSummary,
} from "@/lib/ci-status";
import type { CiCheckRecord, QualityGateStatus } from "@/types/domain";

export type CanonicalLifecycleState =
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "pushing"
  | "push_failed"
  | "fix_pushed"
  | "workflow_failed"
  | "stale"
  | "interrupted"
  | "running"
  | "queued"
  | "completed";

export interface CanonicalRunState {
  state: CanonicalLifecycleState;
  label: string;
  effectiveStage: string | null;
  isWaitingForApproval: boolean;
  canApprove: boolean;
  canReject: boolean;
  canPush: boolean;
  actionBlockedReason: string | null;
  pushedCommitSha: string | null;
  pushedAt: string | null;
  approvalDecision: "approved" | "rejected" | null;
  approvedBy: string | null;
  decidedAt: string | null;
  errorMessage: string | null;
  prState: string | null;
  prCiStatus: DetailedCiOverallStatus;
  prCiFailingCount: number;
}

export interface DeriveCanonicalRunStateInput {
  run: PersistedOrchestrationRun;
  approvals?: readonly PersistedPushApproval[];
  executions?: readonly PersistedPushExecution[];
  intents?: readonly PersistedPushIntent[];
  prState?: string | null;
  ciChecks?: readonly CiCheckRecord[];
  ciSummary?: DetailedCiSummary | null;
  verificationStatus?: string | null;
  qualityGateStatus?: QualityGateStatus | null;
  codingWorkerStatus?: "completed" | "failed" | "no_workspace" | null;
}

function sortByIdDesc<T extends { id: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => b.id - a.id);
}

/**
 * Single authoritative lifecycle derivation used across Overview, Pull Requests,
 * Workflows, Approvals, Sidebar, and Reports. Never marks a run as awaiting
 * approval or actionable once a push, rejection, failure, or stale state exists.
 */
export function deriveCanonicalRunState(
  input: DeriveCanonicalRunStateInput
): CanonicalRunState {
  const { run } = input;
  const approvals = sortByIdDesc(input.approvals ?? []);
  const executions = sortByIdDesc(input.executions ?? []);
  const intents = sortByIdDesc(input.intents ?? []);

  const pushedExec = executions.find((e) => e.status === "pushed") ?? null;
  const pushedIntent = intents.find((i) => i.status === "pushed") ?? null;
  const latestExec = executions[0] ?? null;
  const latestApproval = approvals[0] ?? null;
  const latestIntent = intents[0] ?? null;

  const ciSummary =
    input.ciSummary ??
    (input.ciChecks ? summarizeDetailedCiChecks(input.ciChecks) : null);
  const prState = input.prState ?? null;
  const prCiStatus: DetailedCiOverallStatus =
    ciSummary?.overallStatus ?? "unavailable";
  const prCiFailingCount = ciSummary?.failing ?? 0;

  const withPrContext = (base: Omit<CanonicalRunState, "prState" | "prCiStatus" | "prCiFailingCount">): CanonicalRunState => ({
    ...base,
    prState,
    prCiStatus,
    prCiFailingCount,
  });

  const approvalDecision =
    latestApproval?.decision ?? run.approvalDecision ?? null;
  const approvedBy = latestApproval?.approvedBy ?? null;
  const decidedAt = latestApproval?.decidedAt ?? null;

  if (pushedExec || pushedIntent) {
    return withPrContext({
      state: "fix_pushed",
      label: "Fix pushed",
      effectiveStage: "github_push",
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: "Fix has already been pushed.",
      pushedCommitSha:
        pushedExec?.pushedCommitSha ??
        pushedIntent?.observedRemoteHeadSha ??
        pushedIntent?.localCommitSha ??
        null,
      pushedAt:
        pushedExec?.createdAt ??
        pushedIntent?.resolvedAt ??
        run.completedAt ??
        null,
      approvalDecision: approvalDecision ?? "approved",
      approvedBy,
      decidedAt,
      errorMessage: null,
    });
  }

  if (run.status === "stale" || latestIntent?.status === "manual_review") {
    return withPrContext({
      state: "stale",
      label: "Stale",
      effectiveStage: run.currentStage,
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason:
        latestIntent?.errorMessage ??
        run.lastErrorMessage ??
        "Run is stale and requires manual inspection.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: latestIntent?.errorMessage ?? run.lastErrorMessage ?? null,
    });
  }

  if (
    approvalDecision === "rejected" ||
    (latestExec?.status === "rejected" && approvalDecision !== "approved")
  ) {
    return withPrContext({
      state: "rejected",
      label: "Rejected",
      effectiveStage: "push_approval",
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: "Approval was rejected.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision: "rejected",
      approvedBy,
      decidedAt,
      errorMessage: latestExec?.errorMessage ?? run.lastErrorMessage ?? null,
    });
  }

  if (
    latestExec?.status === "failed" ||
    (latestExec?.status === "rejected" && approvalDecision === "approved") ||
    latestIntent?.status === "failed" ||
    (run.status === "failed" && run.currentStage === "github_push")
  ) {
    return withPrContext({
      state: "push_failed",
      label: "Push failed",
      effectiveStage: "github_push",
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason:
        latestExec?.errorMessage ??
        latestIntent?.errorMessage ??
        run.lastErrorMessage ??
        "Push failed.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage:
        latestExec?.errorMessage ??
        latestIntent?.errorMessage ??
        run.lastErrorMessage ??
        null,
    });
  }

  if (
    run.status === "running" &&
    (approvalDecision === "approved" ||
      run.currentStage === "github_push" ||
      latestIntent?.status === "pending")
  ) {
    return withPrContext({
      state: "pushing",
      label: "Pushing",
      effectiveStage: "github_push",
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: "Push is currently in progress.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: null,
    });
  }

  if (run.status === "failed") {
    return withPrContext({
      state: "workflow_failed",
      label: "Workflow failed",
      effectiveStage: run.currentStage,
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: run.lastErrorMessage ?? "Workflow failed.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: run.lastErrorMessage ?? null,
    });
  }

  if (run.status === "interrupted") {
    return withPrContext({
      state: "interrupted",
      label: "Interrupted",
      effectiveStage: run.currentStage,
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: run.lastErrorMessage ?? "Workflow was interrupted.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: run.lastErrorMessage ?? null,
    });
  }

  if (approvalDecision === "approved") {
    return withPrContext({
      state: "approved",
      label: "Approved",
      effectiveStage: run.currentStage ?? "push_approval",
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: "Already approved; awaiting push completion.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision: "approved",
      approvedBy,
      decidedAt,
      errorMessage: null,
    });
  }

  if (run.status === "waiting_approval") {
    if (
      run.completedAt !== null ||
      run.omegaStatus === "succeeded" ||
      run.omegaStatus === "failed" ||
      run.omegaStatus === "refused"
    ) {
      const failed = run.omegaStatus === "failed" || run.omegaStatus === "refused";
      return withPrContext({
        state: failed ? "workflow_failed" : "completed",
        label: failed ? "Workflow failed" : "Completed",
        effectiveStage: run.currentStage,
        isWaitingForApproval: false,
        canApprove: false,
        canReject: false,
        canPush: false,
        actionBlockedReason: "Workflow has already reached a terminal state.",
        pushedCommitSha: null,
        pushedAt: null,
        approvalDecision,
        approvedBy,
        decidedAt,
        errorMessage: run.lastErrorMessage ?? null,
      });
    }
    if (run.currentStage !== null && run.currentStage !== "push_approval") {
      return withPrContext({
        state: "running",
        label: "Running",
        effectiveStage: run.currentStage,
        isWaitingForApproval: false,
        canApprove: false,
        canReject: false,
        canPush: false,
        actionBlockedReason: `Workflow is at stage '${run.currentStage}', not push_approval.`,
        pushedCommitSha: null,
        pushedAt: null,
        approvalDecision,
        approvedBy,
        decidedAt,
        errorMessage: null,
      });
    }
    return withPrContext({
      state: "awaiting_approval",
      label: "Awaiting approval",
      effectiveStage: run.currentStage ?? "push_approval",
      isWaitingForApproval: true,
      canApprove: true,
      canReject: true,
      canPush: false,
      actionBlockedReason: null,
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision: null,
      approvedBy: null,
      decidedAt: null,
      errorMessage: null,
    });
  }

  if (run.status === "running") {
    return withPrContext({
      state: "running",
      label: "Running",
      effectiveStage: run.currentStage,
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: "Workflow is still running.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: null,
    });
  }

  if (run.status === "queued") {
    return withPrContext({
      state: "queued",
      label: "Queued",
      effectiveStage: run.currentStage,
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: "Workflow is queued.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: null,
    });
  }

  if (
    input.verificationStatus === "failed" ||
    input.verificationStatus === "inconclusive" ||
    run.currentStage === "final_blocked_verification"
  ) {
    return withPrContext({
      state: "workflow_failed",
      label: "Verification failed",
      effectiveStage: "verification",
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: "Verification did not pass.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: "Verification failed.",
    });
  }

  if (
    input.qualityGateStatus === "failed" ||
    run.currentStage === "final_blocked_quality_gate"
  ) {
    return withPrContext({
      state: "workflow_failed",
      label: "Quality gate failed",
      effectiveStage: "sonarqube_gate",
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: "SonarQube quality gate failed.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: "SonarQube quality gate failed.",
    });
  }

  if (
    input.codingWorkerStatus === "failed" ||
    input.codingWorkerStatus === "no_workspace" ||
    run.currentStage === "final_no_workspace"
  ) {
    return withPrContext({
      state: "workflow_failed",
      label: "Coding worker failed",
      effectiveStage: "coding_worker",
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: "Coding worker did not produce a valid fix workspace.",
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: "Coding worker failed to generate a fix.",
    });
  }

  if (prCiStatus === "failing") {
    return withPrContext({
      state: "workflow_failed",
      label: "PR CI failing",
      effectiveStage: "github_ci",
      isWaitingForApproval: false,
      canApprove: false,
      canReject: false,
      canPush: false,
      actionBlockedReason: `${prCiFailingCount} GitHub check(s) failing.`,
      pushedCommitSha: null,
      pushedAt: null,
      approvalDecision,
      approvedBy,
      decidedAt,
      errorMessage: `${prCiFailingCount} GitHub check(s) failing.`,
    });
  }

  return withPrContext({
    state: "completed",
    label: "Completed",
    effectiveStage: run.currentStage,
    isWaitingForApproval: false,
    canApprove: false,
    canReject: false,
    canPush: false,
    actionBlockedReason: "Workflow already completed.",
    pushedCommitSha: null,
    pushedAt: run.completedAt,
    approvalDecision,
    approvedBy,
    decidedAt,
    errorMessage: null,
  });
}
