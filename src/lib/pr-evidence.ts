import type { PersistedOrchestrationRun } from "@/db/repositories/orchestration-runs";
import type {
  PersistedPushApproval,
  PersistedPushExecution,
} from "@/db/repositories/push-records";
import type { PersistedVerificationRecord } from "@/db/repositories/verifications";
import { evaluateSonarQubeQualityGate } from "@/lib/sonarqube-gate";
import type { CiCheckRecord, QualityGateEvaluation } from "@/types/domain";

export type EvidenceDisplayStatus =
  | "passed"
  | "failed"
  | "running"
  | "not_available";

export interface ResolvedVerificationEvidence {
  status: EvidenceDisplayStatus;
  overallStatus: string | null;
  prNumber: number;
  workspaceId: string | null;
  headSha: string | null;
  omegaRunId: string | null;
  modifiedFiles: string[];
  createdAt: string | null;
  isPushedFixEvidence: boolean;
}

export interface ResolvedSonarQubeEvidence extends QualityGateEvaluation {
  displayStatus: EvidenceDisplayStatus;
  omegaRunId: string | null;
  isPushedFixEvidence: boolean;
}

export interface PrEvidenceResolution {
  verification: ResolvedVerificationEvidence;
  qualityGate: ResolvedSonarQubeEvidence;
  currentHeadQualityGate: QualityGateEvaluation;
  latestPush: PersistedPushExecution | null;
  latestApproval: PersistedPushApproval | null;
  latestRun: PersistedOrchestrationRun | null;
}

function isTimestampWithinRun(
  timestamp: string,
  run: PersistedOrchestrationRun
): boolean {
  const ts = Date.parse(timestamp);
  if (Number.isNaN(ts)) return false;
  const startRaw = run.startedAt ?? run.createdAt;
  const start = Date.parse(startRaw);
  if (Number.isNaN(start)) return false;
  if (ts < start - 1000) return false;

  const endRaw = run.completedAt ?? run.updatedAt;
  const end = Date.parse(endRaw);
  if (!Number.isNaN(end) && run.completedAt && ts > end + 1000) {
    return false;
  }
  return true;
}

function findRunIdForVerification(
  verification: PersistedVerificationRecord,
  prNumber: number,
  orchestrationRuns: PersistedOrchestrationRun[],
  pushApprovals: PersistedPushApproval[],
  pushExecutions: PersistedPushExecution[]
): string | null {
  const execMatch = pushExecutions.find(
    (e) => e.prNumber === prNumber && e.workspaceId === verification.workspaceId
  );
  if (execMatch?.omegaRunId) return execMatch.omegaRunId;

  const approvalMatch = pushApprovals.find(
    (a) => a.prNumber === prNumber && a.workspaceId === verification.workspaceId
  );
  if (approvalMatch?.omegaRunId) return approvalMatch.omegaRunId;

  const runMatch = orchestrationRuns.find(
    (r) =>
      r.prNumber === prNumber &&
      isTimestampWithinRun(verification.createdAt, r)
  );
  return runMatch?.omegaRunId ?? null;
}

function findRunIdForHeadSha(
  headSha: string,
  prNumber: number,
  pushApprovals: PersistedPushApproval[],
  pushExecutions: PersistedPushExecution[],
  latestRun: PersistedOrchestrationRun | null
): string | null {
  const execMatch = pushExecutions.find(
    (e) =>
      e.prNumber === prNumber &&
      (e.originalHeadSha === headSha || e.pushedCommitSha === headSha)
  );
  if (execMatch?.omegaRunId) return execMatch.omegaRunId;

  const approvalMatch = pushApprovals.find(
    (a) => a.prNumber === prNumber && a.headSha === headSha
  );
  if (approvalMatch?.omegaRunId) return approvalMatch.omegaRunId;

  return latestRun?.omegaRunId ?? null;
}

export function resolvePrEvidence(params: {
  prNumber: number;
  currentHeadSha: string;
  verifications: PersistedVerificationRecord[];
  checks: CiCheckRecord[];
  orchestrationRuns: PersistedOrchestrationRun[];
  pushApprovals: PersistedPushApproval[];
  pushExecutions: PersistedPushExecution[];
}): PrEvidenceResolution {
  const {
    prNumber,
    currentHeadSha,
    verifications,
    checks,
    orchestrationRuns,
    pushApprovals,
    pushExecutions,
  } = params;

  const prVerifications = verifications.filter((v) => v.prNumber === prNumber);
  const prChecks = checks.filter((c) => c.prNumber === prNumber);
  const prRuns = orchestrationRuns.filter((r) => r.prNumber === prNumber);
  const prApprovals = pushApprovals.filter((a) => a.prNumber === prNumber);
  const prExecutions = pushExecutions.filter((e) => e.prNumber === prNumber);

  const latestRun = prRuns[0] ?? null;
  const latestPush =
    prExecutions.find((e) => e.status === "pushed") ?? prExecutions[0] ?? null;
  const latestSuccessfulPush =
    prExecutions.find((e) => e.status === "pushed") ?? null;
  const latestApproval = prApprovals[0] ?? null;

  const pushedVerification = latestSuccessfulPush
    ? prVerifications.find(
        (v) =>
          v.workspaceId === latestSuccessfulPush.workspaceId &&
          v.headSha === latestSuccessfulPush.originalHeadSha
      ) ??
      prVerifications.find(
        (v) => v.workspaceId === latestSuccessfulPush.workspaceId
      ) ??
      prVerifications.find(
        (v) => v.headSha === latestSuccessfulPush.originalHeadSha
      ) ??
      null
    : null;

  const isVerificationRunning = Boolean(
    latestRun &&
      (latestRun.status === "running" || latestRun.status === "queued") &&
      latestRun.currentStage === "verification"
  );

  const latestVerification = prVerifications[0] ?? pushedVerification ?? null;

  let verification: ResolvedVerificationEvidence;
  if (isVerificationRunning) {
    verification = {
      status: "running",
      overallStatus: latestVerification?.overallStatus ?? null,
      prNumber,
      workspaceId: latestVerification?.workspaceId ?? null,
      headSha: latestVerification?.headSha ?? currentHeadSha,
      omegaRunId: latestRun?.omegaRunId ?? null,
      modifiedFiles: latestVerification?.report.modifiedFiles ?? [],
      createdAt: latestVerification?.createdAt ?? null,
      isPushedFixEvidence: false,
    };
  } else if (latestVerification) {
    const isPushedEvidence = Boolean(
      pushedVerification && latestVerification.id === pushedVerification.id
    );
    const omegaRunId = findRunIdForVerification(
      latestVerification,
      prNumber,
      prRuns,
      prApprovals,
      prExecutions
    );
    verification = {
      status:
        latestVerification.overallStatus === "passed" ? "passed" : "failed",
      overallStatus: latestVerification.overallStatus,
      prNumber,
      workspaceId: latestVerification.workspaceId,
      headSha: latestVerification.headSha,
      omegaRunId,
      modifiedFiles: latestVerification.report.modifiedFiles,
      createdAt: latestVerification.createdAt,
      isPushedFixEvidence: isPushedEvidence,
    };
  } else {
    verification = {
      status: "not_available",
      overallStatus: null,
      prNumber,
      workspaceId: null,
      headSha: null,
      omegaRunId: null,
      modifiedFiles: [],
      createdAt: null,
      isPushedFixEvidence: false,
    };
  }

  const currentHeadQualityGate = evaluateSonarQubeQualityGate({
    prNumber,
    currentHeadSha,
    checks: prChecks,
  });

  const pushedOriginalGate = latestSuccessfulPush
    ? evaluateSonarQubeQualityGate({
        prNumber,
        currentHeadSha: latestSuccessfulPush.originalHeadSha,
        checks: prChecks,
      })
    : null;

  const isSonarStageRunning = Boolean(
    latestRun &&
      (latestRun.status === "running" || latestRun.status === "queued") &&
      latestRun.currentStage === "sonarqube_gate"
  );

  let qualityGate: ResolvedSonarQubeEvidence;
  if (currentHeadQualityGate.status === "passed") {
    qualityGate = {
      ...currentHeadQualityGate,
      displayStatus: "passed",
      omegaRunId: findRunIdForHeadSha(
        currentHeadSha,
        prNumber,
        prApprovals,
        prExecutions,
        latestRun
      ),
      isPushedFixEvidence: Boolean(
        latestSuccessfulPush &&
          latestSuccessfulPush.pushedCommitSha === currentHeadSha
      ),
    };
  } else if (currentHeadQualityGate.status === "failed") {
    qualityGate = {
      ...currentHeadQualityGate,
      displayStatus: "failed",
      omegaRunId: findRunIdForHeadSha(
        currentHeadSha,
        prNumber,
        prApprovals,
        prExecutions,
        latestRun
      ),
      isPushedFixEvidence: false,
    };
  } else if (pushedOriginalGate && pushedOriginalGate.status === "passed") {
    qualityGate = {
      ...pushedOriginalGate,
      displayStatus: "passed",
      omegaRunId: latestSuccessfulPush?.omegaRunId ?? null,
      isPushedFixEvidence: true,
    };
  } else if (
    currentHeadQualityGate.status === "pending" ||
    isSonarStageRunning
  ) {
    qualityGate = {
      ...currentHeadQualityGate,
      displayStatus: "running",
      omegaRunId: latestRun?.omegaRunId ?? null,
      isPushedFixEvidence: false,
    };
  } else {
    qualityGate = {
      ...currentHeadQualityGate,
      displayStatus: "not_available",
      omegaRunId: null,
      isPushedFixEvidence: false,
    };
  }

  return {
    verification,
    qualityGate,
    currentHeadQualityGate,
    latestPush,
    latestApproval,
    latestRun,
  };
}
