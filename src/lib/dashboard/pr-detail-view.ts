import type { PersistedOrchestrationRun } from "@/db/repositories/orchestration-runs";
import type {
  PersistedPushApproval,
  PersistedPushExecution,
} from "@/db/repositories/push-records";
import {
  deriveCanonicalRunState,
  type CanonicalLifecycleState,
} from "@/lib/dashboard/lifecycle";
import type {
  EvidenceDisplayStatus,
  ResolvedSonarQubeEvidence,
  ResolvedVerificationEvidence,
} from "@/lib/pr-evidence";
import type { QualityGateEvaluation } from "@/types/domain";

export type EvidenceBadgeVariant = "success" | "danger" | "info" | "neutral";

export function formatEvidenceLabel(
  status: EvidenceDisplayStatus | null | undefined
): "PASSED" | "FAILED" | "RUNNING" | "NOT AVAILABLE" {
  switch (status) {
    case "passed":
      return "PASSED";
    case "failed":
      return "FAILED";
    case "running":
      return "RUNNING";
    default:
      return "NOT AVAILABLE";
  }
}

export function evidenceBadgeVariant(
  status: EvidenceDisplayStatus | null | undefined
): EvidenceBadgeVariant {
  switch (status) {
    case "passed":
      return "success";
    case "failed":
      return "danger";
    case "running":
      return "info";
    default:
      return "neutral";
  }
}

export interface PrStatusCardViewModel {
  verificationStatus: EvidenceDisplayStatus;
  verificationLabel: "PASSED" | "FAILED" | "RUNNING" | "NOT AVAILABLE";
  verificationVariant: EvidenceBadgeVariant;
  verificationRunId: string | null;
  verificationHeadSha: string | null;
  sonarStatus: EvidenceDisplayStatus;
  sonarLabel: "PASSED" | "FAILED" | "RUNNING" | "NOT AVAILABLE";
  sonarVariant: EvidenceBadgeVariant;
  sonarRunId: string | null;
  sonarHeadSha: string | null;
  sonarCheckName: string | null;
  sonarDetailsUrl: string | null;
  newCommitChecksRunning: boolean;
  newCommitHeadSha: string | null;
  pushStatus: "completed" | "failed" | "rejected" | "pending" | null;
  pushLabel: string;
  pushVariant: "success" | "danger" | "warning" | "neutral";
  pushedCommitSha: string | null;
  pushedOriginalHeadSha: string | null;
  pushedAt: string | null;
  canonicalState: CanonicalLifecycleState | null;
  approvalStatus: "approved" | "rejected" | "pending" | "none";
  approvalLabel: string;
  approvalVariant: "success" | "danger" | "warning" | "neutral";
  approvalDecidedAt: string | null;
  approvalBy: string | null;
}

export function buildPrStatusCardViewModel(input: {
  currentHeadSha: string;
  ciOverallStatus: string;
  latestVerification?: ResolvedVerificationEvidence | null;
  qualityGate?: ResolvedSonarQubeEvidence | null;
  currentHeadQualityGate?: QualityGateEvaluation | null;
  orchestrationRuns?: PersistedOrchestrationRun[];
  pushApprovals?: PersistedPushApproval[];
  pushExecutions?: PersistedPushExecution[];
  taskStatuses?: Array<{ taskType: string; status: string }>;
}): PrStatusCardViewModel {
  const runs = input.orchestrationRuns ?? [];
  const approvals = input.pushApprovals ?? [];
  const executions = input.pushExecutions ?? [];

  const latestRun = runs[0] ?? null;
  const canonical = latestRun
    ? deriveCanonicalRunState({
        run: latestRun,
        approvals: approvals.filter((a) => a.omegaRunId === latestRun.omegaRunId),
        executions: executions.filter((e) => e.omegaRunId === latestRun.omegaRunId),
      })
    : null;
  const latestPush =
    executions.find((e) => e.status === "pushed") ?? executions[0] ?? null;
  const latestApproval = approvals[0] ?? null;

  const pushTask = input.taskStatuses?.find(
    (t) => t.taskType === "github_push"
  );

  let pushStatus: PrStatusCardViewModel["pushStatus"] = null;
  if (
    canonical?.state === "fix_pushed" ||
    latestPush?.status === "pushed" ||
    pushTask?.status === "completed"
  ) {
    pushStatus = "completed";
  } else if (canonical?.state === "push_failed" || latestPush?.status === "failed") {
    pushStatus = "failed";
  } else if (canonical?.state === "rejected" || latestPush?.status === "rejected") {
    pushStatus = "rejected";
  } else if (
    canonical?.state === "pushing" ||
    pushTask?.status === "pending" ||
    pushTask?.status === "in_progress"
  ) {
    pushStatus = "pending";
  }

  const pushLabel =
    pushStatus === "completed"
      ? "PUSHED"
      : pushStatus === "failed"
        ? "FAILED"
        : pushStatus === "rejected"
          ? "REJECTED"
          : pushStatus === "pending"
            ? "PENDING"
            : "NOT PUSHED";

  const pushVariant =
    pushStatus === "completed"
      ? "success"
      : pushStatus === "failed" || pushStatus === "rejected"
        ? "danger"
        : pushStatus === "pending"
          ? "warning"
          : "neutral";

  let approvalStatus: PrStatusCardViewModel["approvalStatus"] = "none";
  let approvalDecidedAt: string | null = null;
  let approvalBy: string | null = null;

  if (latestApproval) {
    approvalStatus = latestApproval.decision;
    approvalDecidedAt = latestApproval.decidedAt;
    approvalBy = latestApproval.approvedBy;
  } else if (latestRun?.approvalDecision) {
    approvalStatus = latestRun.approvalDecision;
    approvalDecidedAt = latestRun.completedAt ?? latestRun.lastTransitionAt;
  } else if (latestRun?.status === "waiting_approval") {
    approvalStatus = "pending";
  }

  const approvalLabel =
    approvalStatus === "approved"
      ? "APPROVED"
      : approvalStatus === "rejected"
        ? "REJECTED"
        : approvalStatus === "pending"
          ? "WAITING FOR APPROVAL"
          : "—";

  const approvalVariant =
    approvalStatus === "approved"
      ? "success"
      : approvalStatus === "rejected"
        ? "danger"
        : approvalStatus === "pending"
          ? "warning"
          : "neutral";

  const verificationStatus: EvidenceDisplayStatus =
    input.latestVerification?.status ?? "not_available";
  const sonarStatus: EvidenceDisplayStatus =
    input.qualityGate?.displayStatus ?? "not_available";

  const pushedNewCommit =
    latestPush?.status === "pushed" &&
    Boolean(latestPush.pushedCommitSha) &&
    latestPush.pushedCommitSha === input.currentHeadSha;

  const newCommitChecksRunning =
    pushedNewCommit &&
    (input.ciOverallStatus === "IN PROGRESS" ||
      input.ciOverallStatus === "pending" ||
      input.currentHeadQualityGate?.status === "pending");

  return {
    verificationStatus,
    verificationLabel: formatEvidenceLabel(verificationStatus),
    verificationVariant: evidenceBadgeVariant(verificationStatus),
    verificationRunId: input.latestVerification?.omegaRunId ?? null,
    verificationHeadSha: input.latestVerification?.headSha ?? null,
    sonarStatus,
    sonarLabel: formatEvidenceLabel(sonarStatus),
    sonarVariant: evidenceBadgeVariant(sonarStatus),
    sonarRunId: input.qualityGate?.omegaRunId ?? null,
    sonarHeadSha: input.qualityGate?.headSha ?? null,
    sonarCheckName: input.qualityGate?.checkName ?? null,
    sonarDetailsUrl: input.qualityGate?.detailsUrl ?? null,
    newCommitChecksRunning,
    newCommitHeadSha: newCommitChecksRunning ? input.currentHeadSha : null,
    pushStatus,
    pushLabel,
    pushVariant,
    pushedCommitSha: canonical?.pushedCommitSha ?? latestPush?.pushedCommitSha ?? null,
    pushedOriginalHeadSha: latestPush?.originalHeadSha ?? null,
    pushedAt: canonical?.pushedAt ?? (latestPush?.status === "pushed" ? latestPush.createdAt : null),
    canonicalState: canonical?.state ?? null,
    approvalStatus,
    approvalLabel,
    approvalVariant,
    approvalDecidedAt,
    approvalBy,
  };
}
