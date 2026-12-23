import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { WorkflowRunRecord, WorkflowRunStore } from "@future-agi/omega-core";
import { loadConfig } from "@/config/env";
import { OrchestrationRunsRepository } from "@/db/repositories/orchestration-runs";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { VerificationsRepository } from "@/db/repositories/verifications";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import { PullRequestService } from "@/services/pr-service";
import type { CanonicalRunState } from "./lifecycle";
import type { PendingApproval } from "./data";

export type EvidenceGateStatus = "passed" | "failed" | "pending" | "unavailable";

export interface InvestigationFindingSummary {
  title: string;
  summary: string;
  file: string | null;
  line: number | null;
  confidence: string | null;
  suggestedFix: string | null;
}

export interface ApprovalInvestigationEvidence {
  identifiedFailure: string | null;
  rootCause: string;
  fileLocation: string | null;
  suggestedFixSummary: string;
  confidence: string | null;
  filesChanged: string[];
  findings: InvestigationFindingSummary[];
  provider: string | null;
  recordedAt: string | null;
}

export interface ApprovalVerificationEvidence {
  status: EvidenceGateStatus;
  rawStatus: string;
  summary: string | null;
  testStatus: string | null;
  testResults: {
    passed: number;
    failed: number;
    total: number | null;
    durationMs: number;
  } | null;
  lintStatus: string | null;
  workspaceId: string;
  verifiedHeadSha: string | null;
  modifiedFiles: string[];
  diffSummary: string | null;
  recordedAt: string | null;
}

export interface ApprovalQualityGateEvidence {
  status: EvidenceGateStatus;
  passed: boolean;
  checkName: string | null;
  conclusion: string | null;
  reason: string | null;
  detailsUrl: string | null;
  evaluatedHeadSha: string | null;
  evaluatedAt: string | null;
  conditions: Array<{ metric: string; status: string; actual?: string; threshold?: string }>;
  metrics: Record<string, string | number> | null;
}

export interface EnrichedApprovalItem {
  omegaRunId: string;
  prNumber: number | null;
  prTitle: string | null;
  prUrl: string | null;
  prState: string | null;
  repository: string | null;
  headSha: string | null;
  verifiedHeadSha: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  prAssociationMissing: boolean;
  prAssociationWarning: string | null;
  workspaceId: string | null;
  workspaceExists: boolean;
  investigation: ApprovalInvestigationEvidence | null;
  verification: ApprovalVerificationEvidence | null;
  qualityGate: ApprovalQualityGateEvidence | null;
  currentStage: string | null;
  canonicalState: string;
  canApprove: boolean;
  canReject: boolean;
  actionBlockedReason: string | null;
  approvalBlockedReasons: string[];
  pushedCommitSha: string | null;
  pushedAt: string | null;
  waitingSince: string | null;
  startedAt: string;
  updatedAt: string;
}

interface WorkflowStepRecord {
  nodeId: string;
  status: string;
  output?: unknown;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function readSucceededStepContent(
  steps: readonly WorkflowStepRecord[],
  nodeId: string
): Record<string, unknown> | null {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.nodeId === nodeId && step.status === "succeeded") {
      const output = asPlainObject(step.output);
      if (!output) return null;
      return asPlainObject(output.content) ?? output;
    }
  }
  return null;
}

function readWaitingStage(steps: readonly WorkflowStepRecord[]): string | null {
  const waiting = [...steps].reverse().find((s) => s.status === "waiting");
  if (waiting?.nodeId) return waiting.nodeId;
  return steps.length > 0 ? steps[steps.length - 1].nodeId : null;
}

function extractPrNumberFromOmegaRecord(record: WorkflowRunRecord | null): number | null {
  if (!record) return null;
  const wrapper = asPlainObject(record.input);
  const inner = asPlainObject(wrapper?.input) ?? wrapper;
  return asPositiveInt(inner?.prNumber);
}

function extractPrNumberFromEvents(
  db: Database.Database,
  omegaRunId: string
): number | null {
  const events = new OrchestrationRunsRepository(db).listEvents(omegaRunId);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const prNum = asPositiveInt(events[i].metadata?.prNumber);
    if (prNum !== null) return prNum;
  }
  return null;
}

function normalizeVerificationStatus(raw: string | null | undefined): EvidenceGateStatus {
  if (raw === "passed" || raw === "passing") return "passed";
  if (raw === "failed" || raw === "failing") return "failed";
  if (raw === "pending" || raw === "inconclusive") return "pending";
  return "unavailable";
}

function normalizeQualityGateStatus(
  raw: string | null | undefined,
  passed: boolean | undefined
): EvidenceGateStatus {
  if (passed === true && (raw === "passed" || raw === "passing")) return "passed";
  if (raw === "failed" || raw === "failing" || passed === false) return "failed";
  if (raw === "pending") return "pending";
  return "unavailable";
}

export interface ResolveApprovalEvidenceOptions {
  db: Database.Database;
  store?: Pick<WorkflowRunStore, "get">;
  workspacesDir?: string;
}

async function loadOmegaRecord(
  runStorePath: string | null,
  omegaRunId: string,
  injectedStore?: Pick<WorkflowRunStore, "get">
): Promise<WorkflowRunRecord | null> {
  if (injectedStore) {
    try {
      return (await injectedStore.get(omegaRunId)) ?? null;
    } catch {
      return null;
    }
  }
  const targetPath = runStorePath ?? loadConfig().omegaRunStorePath;
  if (!targetPath || !fs.existsSync(targetPath)) {
    return null;
  }
  try {
    const { FileWorkflowRunStore } = await import("@future-agi/omega-core");
    const store = new FileWorkflowRunStore(targetPath);
    return (await store.get(omegaRunId)) ?? null;
  } catch {
    return null;
  }
}

export async function resolvePendingApprovalEvidence(
  item: PendingApproval,
  options: ResolveApprovalEvidenceOptions
): Promise<EnrichedApprovalItem> {
  const { db } = options;
  const run = item.run;
  const canonical: CanonicalRunState = item.canonical;
  const workspacesDir = options.workspacesDir ?? loadConfig().workspacesDir;

  const omegaRecord = await loadOmegaRecord(
    run.runStorePath,
    run.omegaRunId,
    options.store
  );
  const steps: WorkflowStepRecord[] = Array.isArray(omegaRecord?.run?.steps)
    ? (omegaRecord!.run!.steps as WorkflowStepRecord[])
    : [];

  // 1. Trace original PR identity from persisted run input / DB / events (never infer from timestamps/branches).
  const resolvedPrNumber =
    run.prNumber ??
    extractPrNumberFromOmegaRecord(omegaRecord) ??
    extractPrNumberFromEvents(db, run.omegaRunId);

  const prRecord =
    resolvedPrNumber !== null
      ? new PullRequestsRepository(db).findByPrNumber(resolvedPrNumber)
      : null;

  const prAssociationMissing = resolvedPrNumber === null || prRecord === null;
  const prAssociationWarning =
    resolvedPrNumber === null
      ? "Data integrity warning: workflow run has no linked PR number."
      : prRecord === null
        ? `Data integrity warning: PR #${resolvedPrNumber} was not found in the database.`
        : null;

  // 2. Extract run-scoped step outputs (rejecting any step belonging to a different PR).
  const rawInvestigator = readSucceededStepContent(steps, "failure_investigator");
  const rawCodingWorker = readSucceededStepContent(steps, "coding_worker");
  const rawVerification = readSucceededStepContent(steps, "verification");
  const rawSonarQube = readSucceededStepContent(steps, "sonarqube_gate");

  const investigatorStep =
    rawInvestigator &&
    (rawInvestigator.prNumber === undefined || rawInvestigator.prNumber === resolvedPrNumber)
      ? rawInvestigator
      : null;
  const codingWorkerStep =
    rawCodingWorker &&
    (rawCodingWorker.prNumber === undefined || rawCodingWorker.prNumber === resolvedPrNumber)
      ? rawCodingWorker
      : null;
  const verificationStep =
    rawVerification &&
    (rawVerification.prNumber === undefined || rawVerification.prNumber === resolvedPrNumber)
      ? rawVerification
      : null;
  const sonarqubeStep =
    rawSonarQube &&
    (rawSonarQube.prNumber === undefined || rawSonarQube.prNumber === resolvedPrNumber)
      ? rawSonarQube
      : null;

  // 3. Resolve workspace & verified head SHA.
  const codingWorkspaceId = asNonEmptyString(codingWorkerStep?.workspaceId);
  const verificationWorkspaceId = asNonEmptyString(verificationStep?.workspaceId);
  const workspaceMismatch =
    codingWorkspaceId !== null &&
    verificationWorkspaceId !== null &&
    codingWorkspaceId !== verificationWorkspaceId;
  const workspaceId = workspaceMismatch
    ? null
    : verificationWorkspaceId ?? codingWorkspaceId;

  const verifiedHeadSha =
    asNonEmptyString(verificationStep?.originalHeadSha) ??
    asNonEmptyString(verificationStep?.headSha) ??
    asNonEmptyString(codingWorkerStep?.originalHeadSha) ??
    asNonEmptyString(codingWorkerStep?.headSha) ??
    null;

  const workspaceExists =
    workspaceId !== null &&
    fs.existsSync(path.resolve(workspacesDir, workspaceId));

  // 4. Investigation evidence (exact run's investigator step, or fallback matched by prNumber + verifiedHeadSha).
  let investigation: ApprovalInvestigationEvidence | null = null;
  if (!prAssociationMissing && investigatorStep) {
    const invObj = asPlainObject(investigatorStep.investigation);
    const rawFindings = Array.isArray(invObj?.findings) ? invObj!.findings : [];
    const findings: InvestigationFindingSummary[] = rawFindings
      .map(asPlainObject)
      .filter((f): f is Record<string, unknown> => f !== null)
      .map((f) => ({
        title: asNonEmptyString(f.title) ?? "Finding",
        summary: asNonEmptyString(f.summary) ?? "",
        file: asNonEmptyString(f.file),
        line: typeof f.line === "number" ? f.line : null,
        confidence: asNonEmptyString(f.confidence),
        suggestedFix: asNonEmptyString(f.suggestedFix),
      }));
    const idx = run.findingIndex ?? 0;
    const primaryFinding = findings[idx] ?? findings[0] ?? null;
    const fileLoc = primaryFinding?.file
      ? primaryFinding.line
        ? `${primaryFinding.file}:${primaryFinding.line}`
        : primaryFinding.file
      : null;

    investigation = {
      identifiedFailure: primaryFinding?.title ?? null,
      rootCause: asNonEmptyString(invObj?.rootCause) ?? "Not recorded",
      fileLocation: fileLoc,
      suggestedFixSummary: asNonEmptyString(invObj?.suggestedFixSummary) ?? "",
      confidence: primaryFinding?.confidence ?? null,
      filesChanged: findings.map((f) => f.file).filter((f): f is string => f !== null),
      findings,
      provider: asNonEmptyString(investigatorStep.provider),
      recordedAt: asNonEmptyString(investigatorStep.timestamp),
    };
  } else if (!prAssociationMissing && resolvedPrNumber !== null && verifiedHeadSha !== null) {
    const dbInv = new InvestigationsRepository(db).findLatestByPrNumber(resolvedPrNumber);
    if (dbInv && dbInv.headSha === verifiedHeadSha) {
      const idx = run.findingIndex ?? 0;
      const primaryFinding = dbInv.findings[idx] ?? dbInv.findings[0] ?? null;
      const fileLoc = primaryFinding?.file
        ? primaryFinding.line
          ? `${primaryFinding.file}:${primaryFinding.line}`
          : primaryFinding.file
        : null;
      investigation = {
        identifiedFailure: primaryFinding?.title ?? null,
        rootCause: dbInv.rootCause,
        fileLocation: fileLoc,
        suggestedFixSummary: dbInv.suggestedFixSummary,
        confidence: primaryFinding?.confidence ?? null,
        filesChanged: dbInv.findings.map((f) => f.file).filter((f): f is string => f !== null),
        findings: dbInv.findings.map((f) => ({
          title: f.title,
          summary: f.evidence ?? "",
          file: f.file,
          line: f.line,
          confidence: f.confidence,
          suggestedFix: f.suggestedFix,
        })),
        provider: dbInv.provider,
        recordedAt: dbInv.createdAt,
      };
    }
  }

  // 5. Verification evidence (exact workspace!).
  let verification: ApprovalVerificationEvidence | null = null;
  if (!prAssociationMissing && resolvedPrNumber !== null && workspaceId !== null) {
    const dbVerification = new VerificationsRepository(db).findLatestByPrAndWorkspace(
      resolvedPrNumber,
      workspaceId
    );
    const vSource = verificationStep ?? (dbVerification?.report as unknown as Record<string, unknown> | undefined) ?? null;
    if (vSource) {
      const rawStatus =
        asNonEmptyString(vSource.overallStatus) ??
        dbVerification?.overallStatus ??
        "unavailable";
      const testObj = asPlainObject(vSource.testResult);
      const lintObj = asPlainObject(vSource.lintResult);
      const passedCount = typeof testObj?.passedCount === "number" ? testObj.passedCount : 0;
      const failedCount = typeof testObj?.failedCount === "number" ? testObj.failedCount : 0;
      const totalCount = typeof testObj?.totalCount === "number" ? testObj.totalCount : null;
      const durationMs = typeof testObj?.durationMs === "number" ? testObj.durationMs : 0;
      const modifiedFiles = Array.isArray(vSource.modifiedFiles)
        ? vSource.modifiedFiles.filter((f): f is string => typeof f === "string")
        : [];
      const vHeadSha =
        asNonEmptyString(vSource.originalHeadSha) ??
        dbVerification?.headSha ??
        verifiedHeadSha;

      verification = {
        status: normalizeVerificationStatus(rawStatus),
        rawStatus,
        summary: testObj
          ? `Tests: ${passedCount} passed, ${failedCount} failed`
          : null,
        testStatus: asNonEmptyString(testObj?.status),
        testResults: testObj
          ? {
              passed: passedCount,
              failed: failedCount,
              total: totalCount,
              durationMs,
            }
          : null,
        lintStatus: asNonEmptyString(lintObj?.status),
        workspaceId,
        verifiedHeadSha: vHeadSha,
        modifiedFiles,
        diffSummary: asNonEmptyString(vSource.diffSummary),
        recordedAt: asNonEmptyString(vSource.timestamp) ?? dbVerification?.createdAt ?? null,
      };
    }
  }

  // 6. SonarQube quality gate evidence (exact commit SHA!).
  let qualityGate: ApprovalQualityGateEvidence | null = null;
  const targetGateSha =
    asNonEmptyString(sonarqubeStep?.headSha) ?? verifiedHeadSha;

  if (!prAssociationMissing && resolvedPrNumber !== null && targetGateSha !== null) {
    // Check if sonarqubeStep matches verifiedHeadSha (when both are present)
    const shaMatchesRun =
      verifiedHeadSha === null || targetGateSha === verifiedHeadSha;

    if (shaMatchesRun) {
      let dbGate = null;
      try {
        dbGate = new PullRequestService(db).evaluateQualityGate(
          resolvedPrNumber,
          targetGateSha
        );
      } catch {
        dbGate = null;
      }

      if (dbGate && dbGate.status !== "missing") {
        qualityGate = {
          status: normalizeQualityGateStatus(dbGate.status, dbGate.passed),
          passed: dbGate.passed,
          checkName: dbGate.checkName,
          conclusion: dbGate.conclusion,
          reason: dbGate.reason,
          detailsUrl: dbGate.detailsUrl,
          evaluatedHeadSha: targetGateSha,
          evaluatedAt: asNonEmptyString(sonarqubeStep?.timestamp),
          conditions: [],
          metrics: null,
        };
      } else if (sonarqubeStep) {
        const rawGateStatus = asNonEmptyString(sonarqubeStep.gateStatus);
        const passed = sonarqubeStep.passed === true;
        qualityGate = {
          status: normalizeQualityGateStatus(rawGateStatus, passed),
          passed,
          checkName: asNonEmptyString(sonarqubeStep.checkName),
          conclusion: asNonEmptyString(sonarqubeStep.conclusion),
          reason: asNonEmptyString(sonarqubeStep.reason),
          detailsUrl: asNonEmptyString(sonarqubeStep.detailsUrl),
          evaluatedHeadSha: targetGateSha,
          evaluatedAt: asNonEmptyString(sonarqubeStep.timestamp),
          conditions: [],
          metrics: null,
        };
      }
    }
  }

  // 7. Approval safety validation.
  const approvalBlockedReasons: string[] = [];

  if (prAssociationMissing || !prRecord) {
    approvalBlockedReasons.push(
      prAssociationWarning ?? "Workflow run is not linked to a valid PR."
    );
  } else {
    if (prRecord.state !== "open") {
      approvalBlockedReasons.push(
        `PR #${prRecord.prNumber} is ${prRecord.state}, not open.`
      );
    }
    if (verifiedHeadSha === null) {
      approvalBlockedReasons.push(
        "Missing verified commit SHA for this workflow run."
      );
    } else if (prRecord.headSha !== verifiedHeadSha) {
      approvalBlockedReasons.push(
        `Stale head SHA: fix was verified for ${verifiedHeadSha.slice(0, 8)}, but PR head is now ${prRecord.headSha.slice(0, 8)}.`
      );
    }
  }

  if (canonical.state !== "awaiting_approval" || !canonical.canApprove) {
    approvalBlockedReasons.push(
      canonical.actionBlockedReason ??
        `Run is in state '${canonical.state}' and cannot be approved.`
    );
  }

  if (workspaceMismatch) {
    approvalBlockedReasons.push(
      `Workspace mismatch between coding worker (${codingWorkspaceId}) and verification (${verificationWorkspaceId}).`
    );
  } else if (workspaceId === null) {
    approvalBlockedReasons.push("No fix workspace recorded for this run.");
  } else if (!workspaceExists) {
    approvalBlockedReasons.push(
      `Fix workspace '${workspaceId}' does not exist on disk.`
    );
  }

  if (!verification) {
    approvalBlockedReasons.push("No verification recorded for this workspace.");
  } else {
    if (verification.status !== "passed") {
      approvalBlockedReasons.push(
        `Verification status is '${verification.rawStatus}', not passed.`
      );
    }
    if (verification.modifiedFiles.length === 0) {
      approvalBlockedReasons.push(
        "No modified files recorded in verification output."
      );
    }
  }

  if (!qualityGate) {
    approvalBlockedReasons.push(
      "No SonarQube quality gate evaluation recorded for the verified commit."
    );
  } else if (!qualityGate.passed || qualityGate.status !== "passed") {
    approvalBlockedReasons.push(
      `SonarQube quality gate status is '${qualityGate.status}'${qualityGate.reason ? `: ${qualityGate.reason}` : "."}`
    );
  }

  const effectiveStage = run.currentStage ?? readWaitingStage(steps);
  const omegaTerminal =
    omegaRecord !== null &&
    (omegaRecord.status === "succeeded" ||
      omegaRecord.status === "failed" ||
      omegaRecord.status === "refused");
  const effectiveCanonicalState = omegaTerminal
    ? omegaRecord.status === "succeeded"
      ? "completed"
      : "workflow_failed"
    : canonical.state;
  if (omegaTerminal) {
    approvalBlockedReasons.push(
      `Omega workflow already reached terminal state '${omegaRecord.status}'.`
    );
  }
  const canApprove = approvalBlockedReasons.length === 0;

  return {
    omegaRunId: run.omegaRunId,
    prNumber: prRecord?.prNumber ?? resolvedPrNumber,
    prTitle: prRecord?.title ?? null,
    prUrl: prRecord?.url ?? null,
    prState: prRecord?.state ?? null,
    repository: prRecord ? `${prRecord.owner}/${prRecord.repo}` : null,
    headSha: prRecord?.headSha ?? null,
    verifiedHeadSha,
    headBranch: prRecord?.headBranch ?? null,
    baseBranch: prRecord?.baseBranch ?? null,
    prAssociationMissing,
    prAssociationWarning,
    workspaceId,
    workspaceExists,
    investigation,
    verification,
    qualityGate,
    currentStage: effectiveStage,
    canonicalState: effectiveCanonicalState,
    canApprove,
    canReject: !omegaTerminal && canonical.canReject,
    actionBlockedReason: approvalBlockedReasons[0] ?? canonical.actionBlockedReason,
    approvalBlockedReasons,
    pushedCommitSha: canonical.pushedCommitSha,
    pushedAt: canonical.pushedAt,
    waitingSince: item.waitingSince,
    startedAt: run.startedAt ?? run.createdAt,
    updatedAt: run.updatedAt,
  };
}

/**
 * Determines whether a resolved approval item is genuinely pending and
 * eligible for the Pending Approvals queue. Excludes pushed, completed,
 * rejected, stale-SHA, closed-PR, or non-push_approval-stage runs.
 */
export function isEligiblePendingApproval(item: EnrichedApprovalItem): boolean {
  if (item.canonicalState !== "awaiting_approval") return false;
  if (item.currentStage !== "push_approval") return false;
  if (item.pushedCommitSha !== null) return false;
  if (!item.prAssociationMissing && item.prState !== null && item.prState !== "open") {
    return false;
  }
  if (item.verifiedHeadSha && item.headSha && item.verifiedHeadSha !== item.headSha) {
    return false;
  }
  return true;
}
