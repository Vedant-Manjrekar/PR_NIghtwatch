import type Database from "better-sqlite3";

export const ORCHESTRATION_RUN_STATUSES = [
  "queued",
  "running",
  "waiting_approval",
  "succeeded",
  "failed",
  "interrupted",
  "stale",
] as const;

export type OrchestrationRunStatus = (typeof ORCHESTRATION_RUN_STATUSES)[number];

export const ORCHESTRATION_EVENT_TYPES = [
  "workflow_started",
  "workflow_resumed",
  "stage_completed",
  "approval_requested",
  "approval_granted",
  "approval_rejected",
  "push_completed",
  "push_failed",
  "workflow_interrupted",
  "marked_stale",
  "workflow_completed",
  "workflow_failed",
] as const;

export type OrchestrationEventType = (typeof ORCHESTRATION_EVENT_TYPES)[number];

const MAX_ERROR_MESSAGE_LENGTH = 2048;
const MAX_EVENT_MESSAGE_LENGTH = 2048;
const MAX_METADATA_JSON_LENGTH = 4096;

const VALID_TRANSITIONS: Record<OrchestrationRunStatus, readonly OrchestrationRunStatus[]> = {
  queued: ["running", "failed", "interrupted", "stale"],
  running: ["waiting_approval", "succeeded", "failed", "interrupted", "stale"],
  waiting_approval: ["running", "succeeded", "failed", "stale"],
  succeeded: [],
  failed: [],
  interrupted: ["running", "stale"],
  stale: [],
};

interface OrchestrationRunRow {
  id: number;
  omega_run_id: string;
  workflow_id: string | null;
  pr_number: number | null;
  finding_index: number | null;
  status: OrchestrationRunStatus;
  omega_status: string | null;
  current_stage: string | null;
  approval_id: string | null;
  approval_decision: "approved" | "rejected" | null;
  run_store_path: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  started_at: string | null;
  completed_at: string | null;
  last_transition_at: string;
  created_at: string;
  updated_at: string;
  instance_id: string | null;
  owner_pid: number | null;
  owner_started_at: string | null;
  heartbeat_at: string | null;
  lease_expires_at: string | null;
  attempt: number;
  idempotency_key: string | null;
  result_omega_run_id: string | null;
  resumed_from_run_id: string | null;
  reconciliation_count: number;
}

interface OrchestrationRunEventRow {
  id: number;
  omega_run_id: string;
  event_type: OrchestrationEventType;
  from_status: OrchestrationRunStatus | null;
  to_status: OrchestrationRunStatus | null;
  stage: string | null;
  message: string | null;
  metadata_json: string | null;
  dedupe_key: string | null;
  created_at: string;
}

export interface PersistedOrchestrationRun {
  id: number;
  omegaRunId: string;
  workflowId: string | null;
  prNumber: number | null;
  findingIndex: number | null;
  status: OrchestrationRunStatus;
  omegaStatus: string | null;
  currentStage: string | null;
  approvalId: string | null;
  approvalDecision: "approved" | "rejected" | null;
  runStorePath: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  lastTransitionAt: string;
  createdAt: string;
  updatedAt: string;
  instanceId: string | null;
  ownerPid: number | null;
  ownerStartedAt: string | null;
  heartbeatAt: string | null;
  leaseExpiresAt: string | null;
  attempt: number;
  idempotencyKey: string | null;
  resultOmegaRunId: string | null;
  resumedFromRunId: string | null;
  reconciliationCount: number;
}

export interface PersistedOrchestrationRunEvent {
  id: number;
  omegaRunId: string;
  eventType: OrchestrationEventType;
  fromStatus: OrchestrationRunStatus | null;
  toStatus: OrchestrationRunStatus | null;
  stage: string | null;
  message: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface CreateOrchestrationRunInput {
  omegaRunId: string;
  workflowId?: string | null;
  prNumber?: number | null;
  findingIndex?: number | null;
  status?: OrchestrationRunStatus;
  omegaStatus?: string | null;
  currentStage?: string | null;
  approvalId?: string | null;
  runStorePath?: string | null;
  startedAt?: string | null;
  now?: string;
  eventType?: OrchestrationEventType;
  eventMessage?: string | null;
  eventMetadata?: Record<string, unknown> | null;
  idempotencyKey?: string | null;
  instanceId?: string | null;
  ownerPid?: number | null;
  ownerStartedAt?: string | null;
  heartbeatAt?: string | null;
  leaseExpiresAt?: string | null;
  attempt?: number;
  resumedFromRunId?: string | null;
  resultOmegaRunId?: string | null;
  eventDedupeKey?: string | null;
}

export interface RecordOrchestrationTransitionInput {
  omegaRunId: string;
  toStatus: OrchestrationRunStatus;
  eventType: OrchestrationEventType;
  now?: string;
  omegaStatus?: string | null;
  currentStage?: string | null;
  approvalId?: string | null;
  approvalDecision?: "approved" | "rejected" | null;
  errorMessage?: string | null;
  errorCode?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  clearCompletedAt?: boolean;
  eventMessage?: string | null;
  eventMetadata?: Record<string, unknown> | null;
  eventDedupeKey?: string | null;
  expectedStatus?: OrchestrationRunStatus;
  /** When set, the transition is refused if this instance no longer owns the run. */
  requireInstanceId?: string | null;
  instanceId?: string | null;
  ownerPid?: number | null;
  ownerStartedAt?: string | null;
  heartbeatAt?: string | null;
  leaseExpiresAt?: string | null;
  resultOmegaRunId?: string | null;
  resumedFromRunId?: string | null;
  reconciliationIncrement?: number;
}

export interface RecordOrchestrationEventInput {
  omegaRunId: string;
  eventType: OrchestrationEventType;
  now?: string;
  toStatus?: OrchestrationRunStatus | null;
  currentStage?: string | null;
  approvalDecision?: "approved" | "rejected" | null;
  eventMessage?: string | null;
  eventMetadata?: Record<string, unknown> | null;
  dedupeKey?: string | null;
}

export type OrchestrationTransitionResult =
  | { ok: true; run: PersistedOrchestrationRun; eventCreated: boolean }
  | {
      ok: false;
      reason: "not_found" | "status_mismatch" | "owner_mismatch";
      current: PersistedOrchestrationRun | null;
    };

export function assertValidOrchestrationTransition(
  from: OrchestrationRunStatus,
  to: OrchestrationRunStatus
): void {
  if (!VALID_TRANSITIONS[from].includes(to)) {
    throw new Error(`Invalid orchestration run transition: ${from} -> ${to}`);
  }
}

function truncate(value: string | null | undefined, maxLength: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength);
}

function clampMetadataValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length <= 512 ? value : `${value.slice(0, 512)}…`;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (depth >= 3) {
    return "[nested]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => clampMetadataValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 20)) {
      result[key.slice(0, 120)] = clampMetadataValue(item, depth + 1);
    }
    return result;
  }
  return String(value).slice(0, 512);
}

function serializeMetadata(metadata: Record<string, unknown> | null | undefined): string | null {
  if (!metadata) {
    return null;
  }
  const json = JSON.stringify(clampMetadataValue(metadata));
  if (json.length <= MAX_METADATA_JSON_LENGTH) {
    return json;
  }
  return JSON.stringify({
    truncated: true,
    keys: Object.keys(metadata).slice(0, 20),
  });
}

function parseMetadata(value: string | null): Record<string, unknown> | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed metadata rows rather than breaking run inspection.
  }
  return null;
}

function mapRun(row: OrchestrationRunRow): PersistedOrchestrationRun {
  return {
    id: row.id,
    omegaRunId: row.omega_run_id,
    workflowId: row.workflow_id,
    prNumber: row.pr_number,
    findingIndex: row.finding_index,
    status: row.status,
    omegaStatus: row.omega_status,
    currentStage: row.current_stage,
    approvalId: row.approval_id,
    approvalDecision: row.approval_decision,
    runStorePath: row.run_store_path,
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    lastTransitionAt: row.last_transition_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    instanceId: row.instance_id,
    ownerPid: row.owner_pid,
    ownerStartedAt: row.owner_started_at,
    heartbeatAt: row.heartbeat_at,
    leaseExpiresAt: row.lease_expires_at,
    attempt: row.attempt ?? 0,
    idempotencyKey: row.idempotency_key,
    resultOmegaRunId: row.result_omega_run_id,
    resumedFromRunId: row.resumed_from_run_id,
    reconciliationCount: row.reconciliation_count ?? 0,
  };
}

function mapEvent(row: OrchestrationRunEventRow): PersistedOrchestrationRunEvent {
  return {
    id: row.id,
    omegaRunId: row.omega_run_id,
    eventType: row.event_type,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    stage: row.stage,
    message: row.message,
    metadata: parseMetadata(row.metadata_json),
    createdAt: row.created_at,
  };
}

function insertEvent(
  db: Database.Database,
  params: {
    omegaRunId: string;
    eventType: OrchestrationEventType;
    fromStatus: OrchestrationRunStatus | null;
    toStatus: OrchestrationRunStatus | null;
    stage: string | null;
    message: string | null;
    metadata: string | null;
    dedupeKey: string | null;
    now: string;
  }
): boolean {
  const result = db
    .prepare(
      `INSERT INTO orchestration_run_events (
         omega_run_id, event_type, from_status, to_status, stage,
         message, metadata_json, dedupe_key, created_at
       )
       SELECT @omegaRunId, @eventType, @fromStatus, @toStatus, @stage,
              @message, @metadata, @dedupeKey, @now
       WHERE NOT EXISTS (
         SELECT 1 FROM orchestration_run_events
         WHERE omega_run_id = @omegaRunId AND dedupe_key = @dedupeKey
       )`
    )
    .run(params);
  return result.changes === 1;
}

export class OrchestrationRunsRepository {
  constructor(private readonly db: Database.Database) {}

  findByOmegaRunId(omegaRunId: string): PersistedOrchestrationRun | null {
    const row = this.db
      .prepare("SELECT * FROM orchestration_runs WHERE omega_run_id = ?")
      .get(omegaRunId) as OrchestrationRunRow | undefined;
    return row ? mapRun(row) : null;
  }

  listByPrNumber(prNumber: number, limit = 20): PersistedOrchestrationRun[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM orchestration_runs WHERE pr_number = ? ORDER BY updated_at DESC, id DESC LIMIT ?"
      )
      .all(prNumber, limit) as OrchestrationRunRow[];
    return rows.map(mapRun);
  }

  listByStatus(status: OrchestrationRunStatus): PersistedOrchestrationRun[] {
    const rows = this.db
      .prepare("SELECT * FROM orchestration_runs WHERE status = ? ORDER BY id ASC")
      .all(status) as OrchestrationRunRow[];
    return rows.map(mapRun);
  }

  listByIdempotencyKey(key: string): PersistedOrchestrationRun[] {
    const rows = this.db
      .prepare("SELECT * FROM orchestration_runs WHERE idempotency_key = ? ORDER BY id ASC")
      .all(key) as OrchestrationRunRow[];
    return rows.map(mapRun);
  }

  listEvents(omegaRunId: string): PersistedOrchestrationRunEvent[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM orchestration_run_events WHERE omega_run_id = ? ORDER BY id ASC"
      )
      .all(omegaRunId) as OrchestrationRunEventRow[];
    return rows.map(mapEvent);
  }

  createIfMissing(input: CreateOrchestrationRunInput): PersistedOrchestrationRun {
    const omegaRunId = input.omegaRunId.trim();
    if (!omegaRunId) {
      throw new Error("omegaRunId is required");
    }
    const now = input.now ?? new Date().toISOString();
    const status = input.status ?? "running";
    const eventType = input.eventType ?? "workflow_started";
    const insertRun = this.db.prepare(
      `INSERT INTO orchestration_runs (
         omega_run_id, workflow_id, pr_number, finding_index, status,
         omega_status, current_stage, approval_id, approval_decision,
         run_store_path, last_error_code, last_error_message, started_at,
         completed_at, last_transition_at, created_at, updated_at,
         instance_id, owner_pid, owner_started_at, heartbeat_at,
         lease_expires_at, attempt, idempotency_key, result_omega_run_id,
         resumed_from_run_id, reconciliation_count
       ) VALUES (
         @omegaRunId, @workflowId, @prNumber, @findingIndex, @status,
         @omegaStatus, @currentStage, @approvalId, NULL,
         @runStorePath, NULL, NULL, @startedAt,
         NULL, @now, @now, @now,
         @instanceId, @ownerPid, @ownerStartedAt, @heartbeatAt,
         @leaseExpiresAt, @attempt, @idempotencyKey, @resultOmegaRunId,
         @resumedFromRunId, 0
       )`
    );

    const tx = this.db.transaction(() => {
      insertRun.run({
        omegaRunId,
        workflowId: truncate(input.workflowId, 255),
        prNumber: Number.isSafeInteger(input.prNumber) ? input.prNumber : null,
        findingIndex: Number.isSafeInteger(input.findingIndex) ? input.findingIndex : null,
        status,
        omegaStatus: truncate(input.omegaStatus, 64),
        currentStage: truncate(input.currentStage, 255),
        approvalId: truncate(input.approvalId, 255),
        runStorePath: truncate(input.runStorePath, 1024),
        startedAt: input.startedAt ?? now,
        now,
        instanceId: truncate(input.instanceId, 255),
        ownerPid: Number.isSafeInteger(input.ownerPid) ? input.ownerPid : null,
        ownerStartedAt: input.ownerStartedAt ?? null,
        heartbeatAt: input.heartbeatAt ?? null,
        leaseExpiresAt: input.leaseExpiresAt ?? null,
        attempt: Number.isSafeInteger(input.attempt) ? input.attempt : 0,
        idempotencyKey: truncate(input.idempotencyKey, 255),
        resultOmegaRunId: truncate(input.resultOmegaRunId, 255),
        resumedFromRunId: truncate(input.resumedFromRunId, 255),
      });
      insertEvent(this.db, {
        omegaRunId,
        eventType,
        fromStatus: null,
        toStatus: status,
        stage: truncate(input.currentStage, 255),
        message: truncate(input.eventMessage, MAX_EVENT_MESSAGE_LENGTH),
        metadata: serializeMetadata(input.eventMetadata),
        dedupeKey: truncate(input.eventDedupeKey, 512),
        now,
      });
    });

    try {
      tx();
    } catch (error) {
      if (!this.isUniqueConstraintError(error) || !this.findByOmegaRunId(omegaRunId)) {
        throw error;
      }
      // Idempotent: an existing index entry wins; do not overwrite Omega-derived history.
    }

    const record = this.findByOmegaRunId(omegaRunId);
    if (!record) {
      throw new Error("Failed to read back orchestration run index record");
    }
    return record;
  }

  /** Legacy API: throws on a concurrent state change. */
  transition(input: RecordOrchestrationTransitionInput): PersistedOrchestrationRun {
    const current = this.findByOmegaRunId(input.omegaRunId.trim());
    if (!current) {
      throw new Error(
        `Orchestration run '${input.omegaRunId}' is not indexed; cannot transition`
      );
    }
    const result = this.transitionIf({ ...input, expectedStatus: current.status });
    if (!result.ok) {
      throw new Error(
        `Concurrent orchestration transition refused for '${input.omegaRunId}': ${result.reason}`
      );
    }
    return result.run;
  }

  /**
   * Compare-and-swap lifecycle transition. The event and the state change are
   * committed together, and an optional owner id prevents a stale process from
   * overwriting a newer owner.
   */
  transitionIf(input: RecordOrchestrationTransitionInput): OrchestrationTransitionResult {
    const omegaRunId = input.omegaRunId.trim();
    const current = this.findByOmegaRunId(omegaRunId);
    if (!current) {
      return { ok: false, reason: "not_found", current: null };
    }
    const expectedStatus = input.expectedStatus ?? current.status;
    assertValidOrchestrationTransition(expectedStatus, input.toStatus);

    const now = input.now ?? new Date().toISOString();
    const clearOwnership = input.toStatus !== "running" && input.toStatus !== "queued";
    const params = {
      omegaRunId,
      status: input.toStatus,
      expectedStatus,
      omegaStatus: truncate(input.omegaStatus, 64),
      currentStage: truncate(input.currentStage, 255),
      approvalId: truncate(input.approvalId, 255),
      approvalDecision: input.approvalDecision ?? null,
      errorCode: truncate(input.errorCode, 128),
      errorMessage: truncate(input.errorMessage, MAX_ERROR_MESSAGE_LENGTH),
      startedAt: input.startedAt ?? null,
      completedAt: input.completedAt ?? null,
      clearCompletedAt: input.clearCompletedAt === true ? 1 : 0,
      now,
      instanceId: truncate(input.instanceId, 255),
      ownerPid: Number.isSafeInteger(input.ownerPid) ? input.ownerPid : null,
      ownerStartedAt: input.ownerStartedAt ?? null,
      heartbeatAt: input.heartbeatAt ?? null,
      leaseExpiresAt: input.leaseExpiresAt ?? null,
      resultOmegaRunId: truncate(input.resultOmegaRunId, 255),
      resumedFromRunId: truncate(input.resumedFromRunId, 255),
      reconciliationIncrement: Number.isSafeInteger(input.reconciliationIncrement)
        ? input.reconciliationIncrement
        : 0,
      clearOwnership: clearOwnership ? 1 : 0,
      requiredInstanceId: truncate(input.requireInstanceId, 255),
    };

    const tx = this.db.transaction(() => {
      const update = this.db
        .prepare(
          `UPDATE orchestration_runs
           SET status = @status,
               omega_status = COALESCE(@omegaStatus, omega_status),
               current_stage = COALESCE(@currentStage, current_stage),
               approval_id = COALESCE(@approvalId, approval_id),
               approval_decision = COALESCE(@approvalDecision, approval_decision),
               last_error_code = COALESCE(@errorCode, last_error_code),
               last_error_message = COALESCE(@errorMessage, last_error_message),
               started_at = COALESCE(@startedAt, started_at),
               completed_at = CASE WHEN @clearCompletedAt = 1
                 THEN @completedAt ELSE COALESCE(@completedAt, completed_at) END,
               instance_id = CASE WHEN @clearOwnership = 1
                 THEN NULL ELSE COALESCE(@instanceId, instance_id) END,
               owner_pid = CASE WHEN @clearOwnership = 1
                 THEN NULL ELSE COALESCE(@ownerPid, owner_pid) END,
               owner_started_at = CASE WHEN @clearOwnership = 1
                 THEN NULL ELSE COALESCE(@ownerStartedAt, owner_started_at) END,
               heartbeat_at = COALESCE(@heartbeatAt, heartbeat_at),
               lease_expires_at = CASE WHEN @clearOwnership = 1
                 THEN NULL ELSE COALESCE(@leaseExpiresAt, lease_expires_at) END,
               result_omega_run_id = COALESCE(@resultOmegaRunId, result_omega_run_id),
               resumed_from_run_id = COALESCE(@resumedFromRunId, resumed_from_run_id),
               reconciliation_count = reconciliation_count + @reconciliationIncrement,
               last_transition_at = @now,
               updated_at = @now
           WHERE omega_run_id = @omegaRunId AND status = @expectedStatus
             AND (@requiredInstanceId IS NULL OR instance_id = @requiredInstanceId)`
        )
        .run(params);

      if (update.changes !== 1) {
        return false;
      }

      const eventCreated = insertEvent(this.db, {
        omegaRunId,
        eventType: input.eventType,
        fromStatus: expectedStatus,
        toStatus: input.toStatus,
        stage: truncate(input.currentStage, 255),
        message: truncate(input.eventMessage, MAX_EVENT_MESSAGE_LENGTH),
        metadata: serializeMetadata(input.eventMetadata),
        dedupeKey: truncate(input.eventDedupeKey, 512),
        now,
      });
      return { updated: true, eventCreated };
    });

    const outcome = tx.immediate();
    if (!outcome || !outcome.updated) {
      const after = this.findByOmegaRunId(omegaRunId);
      if (!after) {
        return { ok: false, reason: "not_found", current: null };
      }
      return {
        ok: false,
        reason: after.status === expectedStatus ? "owner_mismatch" : "status_mismatch",
        current: after,
      };
    }

    const updated = this.findByOmegaRunId(omegaRunId);
    if (!updated) {
      throw new Error("Failed to read back orchestration run index record");
    }
    return { ok: true, run: updated, eventCreated: outcome.eventCreated };
  }

  /** Renew only when this exact instance still owns a running execution. */
  renewExecutionLease(input: {
    omegaRunId: string;
    instanceId: string;
    now: string;
    leaseExpiresAt: string;
  }): boolean {
    const result = this.db
      .prepare(
        `UPDATE orchestration_runs
         SET heartbeat_at = @now, lease_expires_at = @leaseExpiresAt, updated_at = @now
         WHERE omega_run_id = @omegaRunId
           AND status = 'running'
           AND instance_id = @instanceId
           AND lease_expires_at > @now`
      )
      .run(input);
    return result.changes === 1;
  }

  recordEvent(input: RecordOrchestrationEventInput): PersistedOrchestrationRunEvent {
    const current = this.findByOmegaRunId(input.omegaRunId.trim());
    if (!current) {
      throw new Error(
        `Orchestration run '${input.omegaRunId}' is not indexed; cannot record event`
      );
    }

    const now = input.now ?? new Date().toISOString();
    const stage = truncate(input.currentStage ?? current.currentStage, 255);
    const tx = this.db.transaction(() => {
      if (input.approvalDecision || input.currentStage) {
        this.db
          .prepare(
            `UPDATE orchestration_runs
             SET approval_decision = COALESCE(?, approval_decision),
                 current_stage = COALESCE(?, current_stage),
                 updated_at = ?
             WHERE omega_run_id = ?`
          )
          .run(input.approvalDecision ?? null, stage, now, current.omegaRunId);
      }

      insertEvent(this.db, {
        omegaRunId: current.omegaRunId,
        eventType: input.eventType,
        fromStatus: current.status,
        toStatus: input.toStatus ?? null,
        stage,
        message: truncate(input.eventMessage, MAX_EVENT_MESSAGE_LENGTH),
        metadata: serializeMetadata(input.eventMetadata),
        dedupeKey: truncate(input.dedupeKey, 512),
        now,
      });
    });
    tx.immediate();

    const event = this.listEvents(current.omegaRunId).at(-1);
    if (!event) {
      throw new Error("Failed to read back orchestration run event");
    }
    return event;
  }

  /**
   * Moves a provisional local index key onto the real Omega run id. Until this
   * succeeds the key is a `local:` placeholder, never an Omega id.
   */
  rekeyProvisionalRunId(
    provisionalRunId: string,
    actualRunId: string,
    options: { now?: string; resultOmegaRunId?: string | null } = {}
  ): PersistedOrchestrationRun {
    if (provisionalRunId === actualRunId) {
      const same = this.findByOmegaRunId(actualRunId);
      if (!same) {
        throw new Error(`Orchestration run '${actualRunId}' is not indexed`);
      }
      return same;
    }

    const existing = this.findByOmegaRunId(actualRunId);
    if (existing) {
      const provisional = this.findByOmegaRunId(provisionalRunId);
      if (provisional && (provisional.status === "queued" || provisional.status === "running")) {
        this.transitionIf({
          omegaRunId: provisionalRunId,
          expectedStatus: provisional.status,
          toStatus: "stale",
          eventType: "marked_stale",
          now: options.now,
          eventMessage: "Provisional lifecycle key superseded by the real Omega run id",
          eventMetadata: { resultRunId: actualRunId },
          eventDedupeKey: `rekey:${provisionalRunId}`,
        });
      }
      return existing;
    }

    const now = options.now ?? new Date().toISOString();
    const tx = this.db.transaction(() => {
      // Events reference the parent key; defer the FK check until the parent
      // has been renamed inside the same transaction.
      this.db.pragma("defer_foreign_keys = ON");
      this.db
        .prepare(
          "UPDATE orchestration_run_events SET omega_run_id = @actual WHERE omega_run_id = @provisional"
        )
        .run({ actual: actualRunId, provisional: provisionalRunId });
      const result = this.db
        .prepare(
          `UPDATE orchestration_runs
           SET omega_run_id = @actual,
               result_omega_run_id = COALESCE(@resultRunId, result_omega_run_id),
               lease_expires_at = NULL,
               updated_at = @now
           WHERE omega_run_id = @provisional`
        )
        .run({ actual: actualRunId, provisional: provisionalRunId, resultRunId: options.resultOmegaRunId ?? null, now });
      if (result.changes !== 1) {
        throw new Error(`Orchestration run '${provisionalRunId}' is not indexed`);
      }
    });
    tx.immediate();
    this.db.pragma("defer_foreign_keys = OFF");

    const rekeyed = this.findByOmegaRunId(actualRunId);
    if (!rekeyed) {
      throw new Error("Failed to read back rekeyed orchestration run");
    }
    return rekeyed;
  }

  /** Fills lineage fields on terminal rows without changing their status. */
  updateLineageMetadata(
    omegaRunId: string,
    input: {
      now?: string;
      resultOmegaRunId?: string | null;
      resumedFromRunId?: string | null;
    }
  ): PersistedOrchestrationRun {
    const now = input.now ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE orchestration_runs
         SET result_omega_run_id = COALESCE(result_omega_run_id, @resultRunId),
             resumed_from_run_id = COALESCE(resumed_from_run_id, @resumedFromRunId),
             updated_at = @now
         WHERE omega_run_id = @omegaRunId`
      )
      .run({
        omegaRunId,
        resultRunId: truncate(input.resultOmegaRunId, 255),
        resumedFromRunId: truncate(input.resumedFromRunId, 255),
        now,
      });
    const updated = this.findByOmegaRunId(omegaRunId);
    if (!updated) {
      throw new Error(`Orchestration run '${omegaRunId}' is not indexed`);
    }
    return updated;
  }

  /** Fills missing PR/stage/approval metadata on indexed runs without altering status. */
  backfillMissingMetadata(
    omegaRunId: string,
    input: {
      prNumber?: number | null;
      findingIndex?: number | null;
      currentStage?: string | null;
      approvalId?: string | null;
      now?: string;
    }
  ): boolean {
    const now = input.now ?? new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE orchestration_runs
         SET pr_number = COALESCE(pr_number, @prNumber),
             finding_index = COALESCE(finding_index, @findingIndex),
             current_stage = COALESCE(current_stage, @currentStage),
             approval_id = COALESCE(approval_id, @approvalId),
             updated_at = @now
         WHERE omega_run_id = @omegaRunId
           AND (
             (pr_number IS NULL AND @prNumber IS NOT NULL)
             OR (finding_index IS NULL AND @findingIndex IS NOT NULL)
             OR (current_stage IS NULL AND @currentStage IS NOT NULL)
             OR (approval_id IS NULL AND @approvalId IS NOT NULL)
           )`
      )
      .run({
        omegaRunId,
        prNumber: input.prNumber ?? null,
        findingIndex: input.findingIndex ?? null,
        currentStage: truncate(input.currentStage, 255),
        approvalId: truncate(input.approvalId, 255),
        now,
      });
    return result.changes === 1;
  }

  incrementReconciliation(omegaRunId: string, now: string): void {
    this.db
      .prepare(
        `UPDATE orchestration_runs
         SET reconciliation_count = reconciliation_count + 1, updated_at = ?
         WHERE omega_run_id = ?`
      )
      .run(now, omegaRunId);
  }

  private isUniqueConstraintError(error: unknown): boolean {
    return (
      error instanceof Error &&
      /UNIQUE constraint failed/i.test(error.message)
    );
  }
}
