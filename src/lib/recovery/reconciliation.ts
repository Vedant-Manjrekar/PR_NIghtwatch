import type {
  AgentWorkflowRunOutput,
  AgentWorkflowRunStatus,
  WorkflowRunRecord,
  WorkflowRunStore,
} from "@future-agi/omega-core";
import type Database from "better-sqlite3";
import type { AppConfig } from "@/config/env";
import {
  OrchestrationLeaseRepository,
  RECONCILIATION_LEASE_SCOPE,
} from "@/db/repositories/orchestration-leases";
import {
  OrchestrationRunsRepository,
  type OrchestrationRunStatus,
  type PersistedOrchestrationRun,
} from "@/db/repositories/orchestration-runs";
import { PushIntentsRepository } from "@/db/repositories/push-intents";
import { PushRecordsRepository } from "@/db/repositories/push-records";
import { systemClock, type Clock } from "./clock";
import { createInstanceId } from "./ids";
import type { RemoteHeadReader } from "./remote-head";

export type ReconciliationMode = "dry-run" | "write";

export type ReconciliationAction =
  | "leave_running"
  | "leave_waiting"
  | "leave_terminal"
  | "leave_interrupted"
  | "finalize"
  | "mark_interrupted"
  | "mark_stale"
  | "backfill"
  | "resolve_push_intent"
  | "lineage_only";

export interface ReconciliationFinding {
  runId: string;
  action: ReconciliationAction;
  reason: string;
  fromStatus: OrchestrationRunStatus | null;
  toStatus: OrchestrationRunStatus | null;
  omegaStatus: AgentWorkflowRunStatus | null;
  resultRunId: string | null;
  changed: boolean;
  source: string;
}

export interface ReconciliationReport {
  mode: ReconciliationMode;
  startedAt: string;
  finishedAt: string;
  ownerId: string;
  leaseAcquired: boolean;
  leaseExpiresAt: string | null;
  omegaRecords: number;
  findings: ReconciliationFinding[];
  errors: string[];
  counts: Record<ReconciliationAction, number>;
}

function extractOmegaRunMetadata(record: WorkflowRunRecord): {
  prNumber: number | null;
  findingIndex: number | null;
  currentStage: string | null;
  approvalId: string | null;
  verifiedHeadSha: string | null;
} {
  const inputWrapper =
    typeof record.input === "object" && record.input !== null && !Array.isArray(record.input)
      ? (record.input as unknown as Record<string, unknown>)
      : null;
  const rawInput =
    inputWrapper &&
    typeof inputWrapper.input === "object" &&
    inputWrapper.input !== null &&
    !Array.isArray(inputWrapper.input)
      ? (inputWrapper.input as Record<string, unknown>)
      : inputWrapper;

  const prNumber =
    typeof rawInput?.prNumber === "number" &&
    Number.isSafeInteger(rawInput.prNumber) &&
    rawInput.prNumber > 0
      ? rawInput.prNumber
      : null;
  const findingIndex =
    typeof rawInput?.findingIndex === "number" &&
    Number.isSafeInteger(rawInput.findingIndex) &&
    rawInput.findingIndex >= 0
      ? rawInput.findingIndex
      : null;

  const steps = Array.isArray(record.run?.steps) ? record.run.steps : [];
  const waitingStep = [...steps].reverse().find((step) => step.status === "waiting");
  const lastStep = steps.length > 0 ? steps[steps.length - 1] : undefined;
  const currentStage = waitingStep?.nodeId ?? lastStep?.nodeId ?? null;

  let approvalId: string | null = null;
  const waitingOutput =
    waitingStep && typeof waitingStep.output === "object" && waitingStep.output !== null
      ? (waitingStep.output as Record<string, unknown>)
      : null;
  const waitingObj =
    waitingOutput && typeof waitingOutput.waiting === "object" && waitingOutput.waiting !== null
      ? (waitingOutput.waiting as Record<string, unknown>)
      : null;
  if (typeof waitingObj?.approvalId === "string" && waitingObj.approvalId.trim()) {
    approvalId = waitingObj.approvalId.trim();
  }

  let verifiedHeadSha: string | null = null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (
      (step.nodeId === "verification" || step.nodeId === "coding_worker") &&
      step.status === "succeeded" &&
      typeof step.output === "object" &&
      step.output !== null
    ) {
      const out = step.output as Record<string, unknown>;
      const content =
        typeof out.content === "object" && out.content !== null
          ? (out.content as Record<string, unknown>)
          : out;
      if (typeof content.originalHeadSha === "string" && content.originalHeadSha.trim()) {
        verifiedHeadSha = content.originalHeadSha.trim();
        break;
      }
    }
  }

  return { prNumber, findingIndex, currentStage, approvalId, verifiedHeadSha };
}

export interface ReconciliationOptions {
  db: Database.Database;
  mode: ReconciliationMode;
  config?: Pick<
    AppConfig,
    | "omegaRunStorePath"
    | "reconciliationLeaseMs"
    | "reconciliationMissingRunPolicy"
  >;
  storePath?: string;
  store?: Pick<WorkflowRunStore, "list" | "get">;
  clock?: Clock;
  ownerId?: string;
  leaseMs?: number;
  remoteHeadReader?: RemoteHeadReader;
  onError?: (error: unknown) => void;
}

const TERMINAL_STATUSES: ReadonlySet<AgentWorkflowRunStatus> = new Set([
  "succeeded",
  "failed",
  "refused",
]);

function emptyCounts(): Record<ReconciliationAction, number> {
  return {
    leave_running: 0,
    leave_waiting: 0,
    leave_terminal: 0,
    leave_interrupted: 0,
    finalize: 0,
    mark_interrupted: 0,
    mark_stale: 0,
    backfill: 0,
    resolve_push_intent: 0,
    lineage_only: 0,
  };
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function safeRecordStatus(record: WorkflowRunRecord | undefined): AgentWorkflowRunStatus | null {
  const status = record?.status;
  if (
    status === "succeeded" ||
    status === "failed" ||
    status === "refused" ||
    status === "waiting"
  ) {
    return status;
  }
  return null;
}

function lifecycleStatus(status: AgentWorkflowRunStatus): OrchestrationRunStatus {
  return status === "waiting" ? "waiting_approval" : status === "succeeded" ? "succeeded" : "failed";
}

function resultRunIdsFromSteps(
  steps: AgentWorkflowRunOutput["steps"]
): string[] {
  const ids: string[] = [];
  for (const step of steps) {
    const direct = asString(step.output);
    if (direct) {
      ids.push(direct);
    }
    const output = asObject(step.output);
    const content = asObject(output?.content) ?? output;
    for (const key of ["resultRunId", "continuationRunId"]) {
      const id = asString(content?.[key]);
      if (id) {
        ids.push(id);
      }
    }
  }
  return ids;
}

function parentIdFromRecord(record: WorkflowRunRecord): string | null {
  const metadata = asObject(record.metadata);
  const input = asObject(record.input);
  const inputMetadata = asObject(input?.metadata);
  const candidates = [
    metadata?.resumedFromRunId,
    inputMetadata?.resumedFromRunId,
    inputMetadata?.omegaRunId,
  ];
  for (const candidate of candidates) {
    const id = asString(candidate);
    if (id && id !== record.id) {
      return id;
    }
  }
  return null;
}

function newFinding(
  finding: Omit<ReconciliationFinding, "changed"> & { changed?: boolean }
): ReconciliationFinding {
  return { ...finding, changed: finding.changed ?? false };
}

/** Read-only report or explicitly enabled write-mode reconciliation. Never resumes a workflow. */
export async function reconcileOrchestrationRuns(
  options: ReconciliationOptions
): Promise<ReconciliationReport> {
  const clock = options.clock ?? systemClock;
  const ownerId = options.ownerId ?? createInstanceId();
  const now = clock.now();
  const startedAt = now;
  const leaseMs = options.leaseMs ?? options.config?.reconciliationLeaseMs ?? 120_000;
  const report: ReconciliationReport = {
    mode: options.mode,
    startedAt,
    finishedAt: now,
    ownerId,
    leaseAcquired: false,
    leaseExpiresAt: null,
    omegaRecords: 0,
    findings: [],
    errors: [],
    counts: emptyCounts(),
  };

  const runRepo = new OrchestrationRunsRepository(options.db);
  const leaseRepo = new OrchestrationLeaseRepository(options.db);
  const pushRecords = new PushRecordsRepository(options.db);
  const pushIntents = new PushIntentsRepository(options.db);

  const addFinding = (finding: ReconciliationFinding): void => {
    report.findings.push(finding);
    report.counts[finding.action] += 1;
  };

  let acquisition: ReturnType<OrchestrationLeaseRepository["acquire"]> | null = null;
  if (options.mode === "write") {
    acquisition = leaseRepo.acquire({ ownerId, now, leaseMs });
    if (!acquisition.acquired) {
      report.errors.push(
        `Reconciliation lease '${RECONCILIATION_LEASE_SCOPE}' is held by ${acquisition.current?.ownerId ?? "another process"}`
      );
      return report;
    }
    report.leaseAcquired = true;
    report.leaseExpiresAt = acquisition.lease.expiresAt;
  }

  try {
    const storePath = options.storePath ?? options.config?.omegaRunStorePath;
    let store = options.store;
    if (!store) {
      const { FileWorkflowRunStore } = await import("@future-agi/omega-core");
      store = new FileWorkflowRunStore(storePath ?? "./.omega/workflow-runs.json");
    }

    let records: WorkflowRunRecord[] = [];
    try {
      records = await store.list();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      report.errors.push(`Unable to read Omega run store: ${detail}`);
      options.onError?.(error);
    }
    report.omegaRecords = records.length;

    const recordById = new Map<string, WorkflowRunRecord>();
    for (const record of records) {
      try {
        if (asString(record?.id)) {
          recordById.set(record.id, record);
        }
      } catch (error) {
        report.errors.push(`Skipped unreadable Omega record: ${String(error)}`);
      }
    }

    const parentByChild = new Map<string, string>();
    const childrenByParent = new Map<string, string[]>();
    for (const record of records) {
      const parentId = parentIdFromRecord(record);
      if (!parentId || !recordById.has(parentId)) {
        continue;
      }
      parentByChild.set(record.id, parentId);
      const children = childrenByParent.get(parentId) ?? [];
      children.push(record.id);
      childrenByParent.set(parentId, children);
    }

    const runs = runRepo.listByStatus("running")
      .concat(runRepo.listByStatus("queued"))
      .concat(runRepo.listByStatus("waiting_approval"))
      .concat(runRepo.listByStatus("interrupted"))
      .concat(runRepo.listByStatus("succeeded"))
      .concat(runRepo.listByStatus("failed"))
      .concat(runRepo.listByStatus("stale"));
    const indexedIds = new Set(runs.map((run) => run.omegaRunId));

    const resultRunIdsByOriginal = new Map<string, string[]>();
    for (const run of runs) {
      const ids: string[] = [];
      if (run.resultOmegaRunId) {
        ids.push(run.resultOmegaRunId);
      }
      for (const event of runRepo.listEvents(run.omegaRunId)) {
        const metadata = asObject(event.metadata);
        const id = asString(metadata?.resultRunId);
        if (id) {
          ids.push(id);
        }
      }
      const record = recordById.get(run.omegaRunId);
      if (record) {
        ids.push(...resultRunIdsFromSteps(record.run?.steps ?? []));
      }
      resultRunIdsByOriginal.set(run.omegaRunId, [...new Set(ids)]);
    }

    const findTerminalContinuation = (
      originalId: string,
      seen = new Set<string>()
    ): { record: WorkflowRunRecord; source: string } | null => {
      if (seen.has(originalId)) {
        return null;
      }
      seen.add(originalId);
      for (const resultId of resultRunIdsByOriginal.get(originalId) ?? []) {
        const record = recordById.get(resultId);
        if (record && TERMINAL_STATUSES.has(record.status)) {
          return { record, source: `resultRunId:${resultId}` };
        }
      }
      for (const childId of childrenByParent.get(originalId) ?? []) {
        const child = recordById.get(childId);
        if (child && TERMINAL_STATUSES.has(child.status)) {
          return { record: child, source: `continuation:${childId}` };
        }
        const descendant = findTerminalContinuation(childId, seen);
        if (descendant) {
          return descendant;
        }
      }
      return null;
    };

    const write = (fn: () => void): boolean => {
      if (options.mode === "dry-run") {
        return true;
      }
      try {
        fn();
        return true;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        report.errors.push(`Write rejected: ${detail}`);
        options.onError?.(error);
        return false;
      }
    };

    const transition = (
      run: PersistedOrchestrationRun,
      input: Parameters<OrchestrationRunsRepository["transitionIf"]>[0]
    ): boolean => {
      if (options.mode === "dry-run") {
        return true;
      }
      const result = runRepo.transitionIf({
        ...input,
        now,
        eventDedupeKey: input.eventDedupeKey ?? `reconcile:${run.omegaRunId}:${input.toStatus}`,
      });
      if (!result.ok) {
        report.errors.push(
          `Transition refused for '${run.omegaRunId}' (${input.toStatus}): ${result.reason}`
        );
      }
      return result.ok;
    };

    for (const run of runs) {
      const record = recordById.get(run.omegaRunId);
      const omegaStatus = record ? safeRecordStatus(record) : null;

      if (run.status === "succeeded" || run.status === "failed" || run.status === "stale") {
        const terminal = findTerminalContinuation(run.omegaRunId);
        const derivedResult = terminal?.record.id ?? null;
        const derivedParent = terminal
          ? (parentByChild.get(terminal.record.id) ?? run.omegaRunId)
          : null;
        const needsLineage =
          (!run.resultOmegaRunId && derivedResult) ||
          (!run.resumedFromRunId && derivedParent && derivedParent !== run.omegaRunId);
        let changed = false;
        if (needsLineage) {
          changed = write(() => {
            runRepo.updateLineageMetadata(run.omegaRunId, {
              now,
              resultOmegaRunId: derivedResult,
              resumedFromRunId: derivedParent,
            });
          });
        }
        addFinding(
          newFinding({
            runId: run.omegaRunId,
            action: needsLineage ? "lineage_only" : "leave_terminal",
            reason: needsLineage
              ? "Preserved terminal state and reconciled lineage metadata"
              : "Terminal lifecycle state preserved",
            fromStatus: run.status,
            toStatus: run.status,
            omegaStatus,
            resultRunId: derivedResult,
            changed,
            source: terminal?.source ?? "lifecycle-index",
          })
        );
        continue;
      }

      if (run.status === "interrupted") {
        addFinding(
          newFinding({
            runId: run.omegaRunId,
            action: "leave_interrupted",
            reason: "Interrupted runs require an explicit manual resume; reconciliation never resumes",
            fromStatus: run.status,
            toStatus: run.status,
            omegaStatus,
            resultRunId: null,
            changed: false,
            source: "lifecycle-index",
          })
        );
        continue;
      }

      if (run.status === "waiting_approval") {
        // Check if push already completed or Omega already reached a terminal state before marking stale/leaving waiting.
        const approvals = pushRecords.listApprovalsByOmegaRunId(run.omegaRunId);
        const executions = pushRecords.listExecutionsByOmegaRunId(run.omegaRunId);
        const pushedExecution = executions.find((execution) => execution.status === "pushed");
        const approvedExecution =
          pushedExecution &&
          approvals.some(
            (approval) =>
              approval.decision === "approved" &&
              approval.prNumber === pushedExecution.prNumber &&
              (pushedExecution.approvalRecordId === null ||
                approval.id === pushedExecution.approvalRecordId) &&
              (!approval.headBranch || approval.headBranch === pushedExecution.headBranch) &&
              (!approval.baseBranch || approval.baseBranch === pushedExecution.baseBranch) &&
              (!approval.headSha || approval.headSha === pushedExecution.originalHeadSha)
          );
        if (approvedExecution) {
          const changed = transition(run, {
            omegaRunId: run.omegaRunId,
            expectedStatus: "waiting_approval",
            toStatus: "succeeded",
            eventType: "push_completed",
            omegaStatus: "succeeded",
            currentStage: "github_push",
            approvalDecision: "approved",
            completedAt: pushedExecution.createdAt || now,
            eventMessage: "Reconciled waiting approval from verified push audit",
            eventMetadata: {
              recovery: true,
              executionRecordId: pushedExecution.id,
              pushedCommitSha: pushedExecution.pushedCommitSha,
            },
            eventDedupeKey: `reconcile-push-audit:${run.omegaRunId}:${pushedExecution.id}`,
          });
          addFinding(
            newFinding({
              runId: run.omegaRunId,
              action: "resolve_push_intent",
              reason: "Push audit exists and approval is recorded; lifecycle finalized without pushing",
              fromStatus: run.status,
              toStatus: "succeeded",
              omegaStatus: "succeeded",
              resultRunId: run.resultOmegaRunId,
              changed,
              source: "push-executions",
            })
          );
          continue;
        }

        const terminal = findTerminalContinuation(run.omegaRunId);
        const terminalRecord = record && TERMINAL_STATUSES.has(record.status) ? record : null;
        const authoritativeTerminal = terminal?.record ?? terminalRecord;
        if (authoritativeTerminal) {
          const toStatus = lifecycleStatus(authoritativeTerminal.status);
          const changed = transition(run, {
            omegaRunId: run.omegaRunId,
            expectedStatus: "waiting_approval",
            toStatus,
            eventType: toStatus === "succeeded" ? "workflow_completed" : "workflow_failed",
            omegaStatus: authoritativeTerminal.status,
            currentStage: toStatus === "succeeded" ? "github_push" : "push_approval",
            completedAt: authoritativeTerminal.endedAt || now,
            resultOmegaRunId:
              authoritativeTerminal.id === run.omegaRunId ? null : authoritativeTerminal.id,
            eventMessage: `Reconciled waiting approval to terminal Omega state ${authoritativeTerminal.status}`,
            eventMetadata: {
              recovery: true,
              resultRunId: authoritativeTerminal.id,
              source: terminal?.source ?? "omega-record",
            },
            eventDedupeKey: `reconcile-terminal:${run.omegaRunId}:${authoritativeTerminal.id}`,
          });
          addFinding(
            newFinding({
              runId: run.omegaRunId,
              action: "finalize",
              reason: `Authoritative Omega run is terminal (${authoritativeTerminal.status})`,
              fromStatus: run.status,
              toStatus,
              omegaStatus: authoritativeTerminal.status,
              resultRunId: authoritativeTerminal.id,
              changed,
              source: terminal?.source ?? "omega-run-store",
            })
          );
          continue;
        }

        if (!record || !omegaStatus) {
          const changed = transition(run, {
            omegaRunId: run.omegaRunId,
            expectedStatus: "waiting_approval",
            toStatus: "stale",
            eventType: "marked_stale",
            eventMessage: "Authoritative Omega record missing or unusable while awaiting approval",
            eventMetadata: { reason: "OMEGA_RECORD_MISSING" },
            errorCode: "OMEGA_RECORD_MISSING",
            eventDedupeKey: `reconcile-stale:${run.omegaRunId}:omega_missing`,
          });
          addFinding(
            newFinding({
              runId: run.omegaRunId,
              action: "mark_stale",
              reason: "Authoritative Omega record missing or unusable; approval untouched",
              fromStatus: run.status,
              toStatus: "stale",
              omegaStatus,
              resultRunId: null,
              changed,
              source: "omega-run-store",
            })
          );
          continue;
        }
        const meta = extractOmegaRunMetadata(record);
        const backfilled = write(() =>
          runRepo.backfillMissingMetadata(run.omegaRunId, {
            prNumber: meta.prNumber,
            findingIndex: meta.findingIndex,
            currentStage: meta.currentStage,
            approvalId: meta.approvalId,
            now,
          })
        );
        const effectivePrNumber = run.prNumber ?? meta.prNumber;
        const prRow =
          effectivePrNumber !== null
            ? (options.db
                .prepare("SELECT head_sha FROM pull_requests WHERE pr_number = ?")
                .get(effectivePrNumber) as { head_sha: string } | undefined)
            : undefined;
        if (
          meta.verifiedHeadSha &&
          prRow?.head_sha &&
          prRow.head_sha !== meta.verifiedHeadSha
        ) {
          const changed = transition(run, {
            omegaRunId: run.omegaRunId,
            expectedStatus: "waiting_approval",
            toStatus: "stale",
            eventType: "marked_stale",
            eventMessage: `Verified head SHA ${meta.verifiedHeadSha.slice(0, 8)} superseded by PR head SHA ${prRow.head_sha.slice(0, 8)}`,
            eventMetadata: {
              recovery: true,
              reason: "STALE_HEAD_SHA",
              verifiedHeadSha: meta.verifiedHeadSha,
              prHeadSha: prRow.head_sha,
            },
            errorCode: "STALE_HEAD_SHA",
            errorMessage: `Stale head SHA: verified for ${meta.verifiedHeadSha.slice(0, 8)}, PR head is now ${prRow.head_sha.slice(0, 8)}.`,
            eventDedupeKey: `reconcile-stale-sha:${run.omegaRunId}:${prRow.head_sha}`,
          });
          addFinding(
            newFinding({
              runId: run.omegaRunId,
              action: "mark_stale",
              reason: `Verified head SHA ${meta.verifiedHeadSha.slice(0, 8)} superseded by PR head SHA ${prRow.head_sha.slice(0, 8)}`,
              fromStatus: run.status,
              toStatus: "stale",
              omegaStatus,
              resultRunId: null,
              changed,
              source: "pull-requests",
            })
          );
          continue;
        }
        addFinding(
          newFinding({
            runId: run.omegaRunId,
            action: "leave_waiting",
            reason: backfilled
              ? "Waiting approval preserved; backfilled missing PR/stage metadata"
              : "Waiting approval preserved; approved decisions are never auto-resumed",
            fromStatus: run.status,
            toStatus: run.status,
            omegaStatus,
            resultRunId: null,
            changed: backfilled,
            source: "omega-run-store",
          })
        );
        continue;
      }

      const leaseFresh =
        Boolean(run.instanceId) &&
        Boolean(run.leaseExpiresAt) &&
        Date.parse(run.leaseExpiresAt!) > Date.parse(now);
      if (leaseFresh) {
        addFinding(
          newFinding({
            runId: run.omegaRunId,
            action: "leave_running",
            reason: "Execution lease is fresh; active work untouched",
            fromStatus: run.status,
            toStatus: run.status,
            omegaStatus,
            resultRunId: null,
            changed: false,
            source: "lifecycle-index",
          })
        );
        continue;
      }

      const terminal = findTerminalContinuation(run.omegaRunId);
      const terminalRecord = record && TERMINAL_STATUSES.has(record.status) ? record : null;
      const authoritativeTerminal = terminal?.record ?? terminalRecord;
      if (authoritativeTerminal) {
        const toStatus = lifecycleStatus(authoritativeTerminal.status);
        const changed = transition(run, {
          omegaRunId: run.omegaRunId,
          expectedStatus: run.status,
          toStatus,
          eventType: toStatus === "succeeded" ? "workflow_completed" : "workflow_failed",
          omegaStatus: authoritativeTerminal.status,
          completedAt: authoritativeTerminal.endedAt || now,
          resultOmegaRunId:
            authoritativeTerminal.id === run.omegaRunId ? null : authoritativeTerminal.id,
          eventMessage: `Reconciled expired execution to terminal Omega state ${authoritativeTerminal.status}`,
          eventMetadata: {
            recovery: true,
            resultRunId: authoritativeTerminal.id,
            source: terminal?.source ?? "omega-record",
          },
          eventDedupeKey: `reconcile-terminal:${run.omegaRunId}:${authoritativeTerminal.id}`,
        });
        addFinding(
          newFinding({
            runId: run.omegaRunId,
            action: "finalize",
            reason: `Authoritative Omega run is terminal (${authoritativeTerminal.status})`,
            fromStatus: run.status,
            toStatus,
            omegaStatus: authoritativeTerminal.status,
            resultRunId: authoritativeTerminal.id,
            changed,
            source: terminal?.source ?? "omega-run-store",
          })
        );
        continue;
      }

      const approvals = pushRecords.listApprovalsByOmegaRunId(run.omegaRunId);
      const executions = pushRecords.listExecutionsByOmegaRunId(run.omegaRunId);
      const pushedExecution = executions.find((execution) => execution.status === "pushed");
      const approvedExecution =
        pushedExecution &&
        approvals.some(
          (approval) =>
            approval.decision === "approved" &&
            approval.prNumber === pushedExecution.prNumber &&
            (pushedExecution.approvalRecordId === null ||
              approval.id === pushedExecution.approvalRecordId) &&
            (!approval.headBranch || approval.headBranch === pushedExecution.headBranch) &&
            (!approval.baseBranch || approval.baseBranch === pushedExecution.baseBranch) &&
            (!approval.headSha || approval.headSha === pushedExecution.originalHeadSha)
        );
      const intents = pushIntents.listByOmegaRunId(run.omegaRunId);
      const pendingIntent = intents.find((intent) => intent.status === "pending");

      if (approvedExecution) {
        const changed = transition(run, {
          omegaRunId: run.omegaRunId,
          expectedStatus: run.status,
          toStatus: "succeeded",
          eventType: "push_completed",
          omegaStatus: "succeeded",
          currentStage: "github_push",
          approvalDecision: "approved",
          completedAt: pushedExecution.createdAt || now,
          eventMessage: "Reconciled expired execution from verified push audit",
          eventMetadata: {
            recovery: true,
            executionRecordId: pushedExecution.id,
            pushedCommitSha: pushedExecution.pushedCommitSha,
          },
          eventDedupeKey: `reconcile-push-audit:${run.omegaRunId}:${pushedExecution.id}`,
        });
        addFinding(
          newFinding({
            runId: run.omegaRunId,
            action: "resolve_push_intent",
            reason: "Push audit exists and approval is recorded; lifecycle finalized without pushing",
            fromStatus: run.status,
            toStatus: "succeeded",
            omegaStatus: "succeeded",
            resultRunId: run.resultOmegaRunId,
            changed,
            source: "push-executions",
          })
        );
        continue;
      }

      if (pendingIntent) {
        const localSha = pendingIntent.localCommitSha;
        const intentApproval =
          approvals.find((approval) => approval.id === pendingIntent.approvalRecordId) ??
          approvals.find((approval) => approval.approvalId === pendingIntent.approvalId) ??
          null;
        let approvalError: string | null = null;
        if (pendingIntent.headBranch === pendingIntent.baseBranch) {
          approvalError = "PUSH_INTENT_TARGETS_BASE_BRANCH";
        } else if (!intentApproval || intentApproval.decision !== "approved") {
          approvalError = "APPROVED_PUSH_RECORD_MISSING";
        } else if (
          intentApproval.prNumber !== pendingIntent.prNumber ||
          (intentApproval.workspaceId &&
            intentApproval.workspaceId !== pendingIntent.workspaceId) ||
          (intentApproval.headBranch && intentApproval.headBranch !== pendingIntent.headBranch) ||
          (intentApproval.baseBranch && intentApproval.baseBranch !== pendingIntent.baseBranch) ||
          (intentApproval.headSha && intentApproval.headSha !== pendingIntent.originalHeadSha)
        ) {
          approvalError = "APPROVAL_BINDING_MISMATCH";
        }

        let observedRemoteSha: string | null = null;
        let observationError: string | null = approvalError;
        if (approvalError) {
          // Never invent or resolve an intent without an authoritative approval record.
        } else if (!options.remoteHeadReader) {
          observationError = "REMOTE_READER_UNAVAILABLE";
        } else if (!localSha) {
          observationError = "LOCAL_COMMIT_SHA_MISSING";
        } else {
          try {
            observedRemoteSha = await options.remoteHeadReader({
              prNumber: pendingIntent.prNumber,
              workspaceId: pendingIntent.workspaceId,
              headBranch: pendingIntent.headBranch,
              baseBranch: pendingIntent.baseBranch,
              originalHeadSha: pendingIntent.originalHeadSha,
            });
            if (!observedRemoteSha) {
              observationError = "REMOTE_HEAD_UNAVAILABLE";
            }
          } catch (error) {
            observationError = error instanceof Error ? error.message : String(error);
            options.onError?.(error);
          }
        }

        if (
          !observationError &&
          typeof observedRemoteSha === "string" &&
          observedRemoteSha === localSha
        ) {
          let changed = false;
          if (options.mode === "write") {
            try {
              const execution = pushRecords.recordExecution({
                prNumber: pendingIntent.prNumber,
                workspaceId: pendingIntent.workspaceId,
                omegaRunId: pendingIntent.omegaRunId,
                approvalRecordId: pendingIntent.approvalRecordId,
                headBranch: pendingIntent.headBranch,
                baseBranch: pendingIntent.baseBranch,
                originalHeadSha: pendingIntent.originalHeadSha,
                pushedCommitSha: observedRemoteSha,
                status: "pushed",
                autonomous: pendingIntent.autonomous,
                commitMessage: pendingIntent.commitMessage,
                modifiedFiles: pendingIntent.modifiedFiles,
                createdAt: now,
                intentKey: pendingIntent.intentKey,
              });
              pushIntents.markPushed({
                intentKey: pendingIntent.intentKey,
                observedRemoteHeadSha: observedRemoteSha,
                resolvedAt: now,
              });
              changed = transition(run, {
                omegaRunId: run.omegaRunId,
                expectedStatus: run.status,
                toStatus: "succeeded",
                eventType: "push_completed",
                omegaStatus: "succeeded",
                currentStage: "github_push",
                approvalDecision: "approved",
                completedAt: now,
                eventMessage: "Reconciled pending push intent from matching remote commit",
                eventMetadata: {
                  recovery: true,
                  intentKey: pendingIntent.intentKey,
                  executionRecordId: execution.id,
                  pushedCommitSha: observedRemoteSha,
                },
                eventDedupeKey: `reconcile-intent:${run.omegaRunId}:${pendingIntent.intentKey}`,
              });
            } catch (error) {
              report.errors.push(
                `Push intent reconciliation failed: ${error instanceof Error ? error.message : String(error)}`
              );
              options.onError?.(error);
            }
          } else {
            changed = true;
          }
          addFinding(
            newFinding({
              runId: run.omegaRunId,
              action: "resolve_push_intent",
              reason: "Remote commit matches pending intent; audit reconciled idempotently without pushing",
              fromStatus: run.status,
              toStatus: "succeeded",
              omegaStatus: "succeeded",
              resultRunId: run.resultOmegaRunId,
              changed,
              source: "push-intents",
            })
          );
          continue;
        }

        const reason =
          observationError ??
          `Remote head (${observedRemoteSha}) does not match intended commit (${localSha})`;
        let changed = false;
        if (options.mode === "write") {
          changed = write(() => {
            pushIntents.markRequiresManualReview({
              intentKey: pendingIntent.intentKey,
              reason,
              observedRemoteHeadSha: observedRemoteSha,
              resolvedAt: now,
            });
            transition(run, {
              omegaRunId: run.omegaRunId,
              expectedStatus: run.status,
              toStatus: "interrupted",
              eventType: "workflow_interrupted",
              omegaStatus: omegaStatus,
              errorCode: "PUSH_INTENT_MANUAL_REVIEW",
              errorMessage: reason,
              eventMessage: "Pending push intent requires manual reconciliation",
              eventMetadata: { recovery: true, intentKey: pendingIntent.intentKey },
              eventDedupeKey: `reconcile-intent-manual:${run.omegaRunId}:${pendingIntent.intentKey}`,
            });
          });
        } else {
          changed = true;
        }
        addFinding(
          newFinding({
            runId: run.omegaRunId,
            action: "mark_interrupted",
            reason: `Pending push intent requires manual review: ${reason}`,
            fromStatus: run.status,
            toStatus: "interrupted",
            omegaStatus,
            resultRunId: null,
            changed,
            source: "push-intents",
          })
        );
        continue;
      }

      const missingPolicy =
        options.config?.reconciliationMissingRunPolicy ?? "interrupted";
      const toStatus: OrchestrationRunStatus = missingPolicy;
      const changed = transition(run, {
        omegaRunId: run.omegaRunId,
        expectedStatus: run.status,
        toStatus,
        eventType: toStatus === "stale" ? "marked_stale" : "workflow_interrupted",
        omegaStatus: omegaStatus,
        errorCode: "OMEGA_RECORD_MISSING",
        errorMessage: "No authoritative terminal Omega record or push audit was found",
        eventMessage: "Expired execution with no authoritative run record",
        eventMetadata: { recovery: true, policy: missingPolicy },
        eventDedupeKey: `reconcile-missing:${run.omegaRunId}:${missingPolicy}`,
      });
      addFinding(
        newFinding({
          runId: run.omegaRunId,
          action: toStatus === "stale" ? "mark_stale" : "mark_interrupted",
          reason: "Expired ownership and no authoritative Omega record; no work resumed",
          fromStatus: run.status,
          toStatus,
          omegaStatus,
          resultRunId: null,
          changed,
          source: "omega-run-store",
        })
      );
    }

    for (const record of records) {
      if (indexedIds.has(record.id) || !safeRecordStatus(record)) {
        continue;
      }
      const status = lifecycleStatus(record.status);
      const parentId = parentByChild.get(record.id) ?? null;
      const meta = extractOmegaRunMetadata(record);
      const changed = write(() => {
        runRepo.createIfMissing({
          omegaRunId: record.id,
          workflowId: record.workflowId,
          prNumber: meta.prNumber,
          findingIndex: meta.findingIndex,
          currentStage: meta.currentStage,
          approvalId: meta.approvalId,
          status,
          omegaStatus: record.status,
          runStorePath: options.storePath ?? options.config?.omegaRunStorePath ?? null,
          startedAt: record.startedAt,
          now,
          eventType: "workflow_started",
          eventDedupeKey: `backfill:${record.id}`,
          eventMessage: "Backfilled lifecycle index from authoritative Omega record",
          eventMetadata: { recovery: true, source: "omega-run-store" },
          resumedFromRunId: parentId,
          resultOmegaRunId: parentId ? record.id : null,
        });
      });
      addFinding(
        newFinding({
          runId: record.id,
          action: "backfill",
          reason: "Orphaned Omega record indexed without executing it",
          fromStatus: null,
          toStatus: status,
          omegaStatus: record.status,
          resultRunId: parentId ? record.id : null,
          changed,
          source: "omega-run-store",
        })
      );
    }

    if (options.mode === "write") {
      for (const run of runs) {
        write(() => runRepo.incrementReconciliation(run.omegaRunId, now));
      }
      leaseRepo.renew({ ownerId, now: clock.now(), leaseMs });
    }
  } finally {
    if (options.mode === "write" && acquisition?.acquired) {
      leaseRepo.release(RECONCILIATION_LEASE_SCOPE, ownerId);
      report.leaseAcquired = false;
    }
    report.finishedAt = clock.now();
  }

  return report;
}
