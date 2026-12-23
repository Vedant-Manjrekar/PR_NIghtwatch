import type Database from "better-sqlite3";

export type PushIntentStatus =
  | "pending"
  | "pushed"
  | "manual_review"
  | "failed"
  | "abandoned";

interface PushIntentRow {
  id: number;
  intent_key: string;
  omega_run_id: string | null;
  approval_id: string | null;
  approval_record_id: number | null;
  pr_number: number;
  workspace_id: string;
  head_branch: string;
  base_branch: string;
  original_head_sha: string;
  local_commit_sha: string | null;
  status: PushIntentStatus;
  observed_remote_head_sha: string | null;
  commit_message: string | null;
  modified_files_json: string;
  autonomous: number;
  error_message: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface PersistedPushIntent {
  id: number;
  intentKey: string;
  omegaRunId: string | null;
  approvalId: string | null;
  approvalRecordId: number | null;
  prNumber: number;
  workspaceId: string;
  headBranch: string;
  baseBranch: string;
  originalHeadSha: string;
  localCommitSha: string | null;
  status: PushIntentStatus;
  observedRemoteHeadSha: string | null;
  commitMessage: string | null;
  modifiedFiles: string[];
  autonomous: boolean;
  errorMessage: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface CreatePushIntentInput {
  intentKey: string;
  omegaRunId?: string | null;
  approvalId?: string | null;
  approvalRecordId?: number | null;
  prNumber: number;
  workspaceId: string;
  headBranch: string;
  baseBranch: string;
  originalHeadSha: string;
  commitMessage?: string | null;
  modifiedFiles: string[];
  autonomous: boolean;
  now?: string;
}

function mapRow(row: PushIntentRow): PersistedPushIntent {
  let modifiedFiles: string[] = [];
  try {
    const parsed = JSON.parse(row.modified_files_json) as unknown;
    if (Array.isArray(parsed)) {
      modifiedFiles = parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    modifiedFiles = [];
  }
  return {
    id: row.id,
    intentKey: row.intent_key,
    omegaRunId: row.omega_run_id,
    approvalId: row.approval_id,
    approvalRecordId: row.approval_record_id,
    prNumber: row.pr_number,
    workspaceId: row.workspace_id,
    headBranch: row.head_branch,
    baseBranch: row.base_branch,
    originalHeadSha: row.original_head_sha,
    localCommitSha: row.local_commit_sha,
    status: row.status,
    observedRemoteHeadSha: row.observed_remote_head_sha,
    commitMessage: row.commit_message,
    modifiedFiles,
    autonomous: row.autonomous === 1,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

export class PushIntentsRepository {
  constructor(private readonly db: Database.Database) {}

  createIfMissing(input: CreatePushIntentInput): PersistedPushIntent {
    const now = input.now ?? new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO push_intents (
             intent_key, omega_run_id, approval_id, approval_record_id,
             pr_number, workspace_id, head_branch, base_branch,
             original_head_sha, local_commit_sha, status, observed_remote_head_sha,
             commit_message, modified_files_json, autonomous, error_message,
             created_at, resolved_at
           ) VALUES (
             @intentKey, @omegaRunId, @approvalId, @approvalRecordId,
             @prNumber, @workspaceId, @headBranch, @baseBranch,
             @originalHeadSha, NULL, 'pending', NULL,
             @commitMessage, @modifiedFiles, @autonomous, NULL,
             @now, NULL
           )
           ON CONFLICT(intent_key) DO NOTHING`
        )
        .run({
          intentKey: input.intentKey,
          omegaRunId: input.omegaRunId ?? null,
          approvalId: input.approvalId ?? null,
          approvalRecordId: Number.isSafeInteger(input.approvalRecordId)
            ? input.approvalRecordId
            : null,
          prNumber: input.prNumber,
          workspaceId: input.workspaceId,
          headBranch: input.headBranch,
          baseBranch: input.baseBranch,
          originalHeadSha: input.originalHeadSha,
          commitMessage: input.commitMessage ?? null,
          modifiedFiles: JSON.stringify(input.modifiedFiles ?? []),
          autonomous: input.autonomous ? 1 : 0,
          now,
        });
    });
    tx.immediate();
    const intent = this.findByKey(input.intentKey);
    if (!intent) {
      throw new Error("Failed to read back push intent");
    }
    return intent;
  }

  findByKey(intentKey: string): PersistedPushIntent | null {
    const row = this.db
      .prepare("SELECT * FROM push_intents WHERE intent_key = ?")
      .get(intentKey) as PushIntentRow | undefined;
    return row ? mapRow(row) : null;
  }

  listByStatus(status: PushIntentStatus): PersistedPushIntent[] {
    const rows = this.db
      .prepare("SELECT * FROM push_intents WHERE status = ? ORDER BY id ASC")
      .all(status) as PushIntentRow[];
    return rows.map(mapRow);
  }

  listByOmegaRunId(omegaRunId: string): PersistedPushIntent[] {
    const rows = this.db
      .prepare("SELECT * FROM push_intents WHERE omega_run_id = ? ORDER BY id ASC")
      .all(omegaRunId) as PushIntentRow[];
    return rows.map(mapRow);
  }

  recordLocalCommit(intentKey: string, localCommitSha: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE push_intents
         SET local_commit_sha = @localCommitSha
         WHERE intent_key = @intentKey AND status = 'pending'`
      )
      .run({ intentKey, localCommitSha });
    return result.changes === 1;
  }

  markPushed(input: {
    intentKey: string;
    observedRemoteHeadSha: string;
    resolvedAt?: string;
  }): boolean {
    const resolvedAt = input.resolvedAt ?? new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE push_intents
         SET status = 'pushed',
             observed_remote_head_sha = @observedRemoteHeadSha,
             local_commit_sha = COALESCE(local_commit_sha, @observedRemoteHeadSha),
             resolved_at = COALESCE(resolved_at, @resolvedAt),
             error_message = NULL
         WHERE intent_key = @intentKey AND status IN ('pending', 'pushed')`
      )
      .run({
        intentKey: input.intentKey,
        observedRemoteHeadSha: input.observedRemoteHeadSha,
        resolvedAt,
      });
    return result.changes === 1;
  }

  markRequiresManualReview(input: {
    intentKey: string;
    reason: string;
    status?: "manual_review" | "failed" | "abandoned";
    observedRemoteHeadSha?: string | null;
    resolvedAt?: string;
  }): boolean {
    const resolvedAt = input.resolvedAt ?? new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE push_intents
         SET status = @status,
             observed_remote_head_sha = COALESCE(@observedRemoteHeadSha, observed_remote_head_sha),
             error_message = @reason,
             resolved_at = @resolvedAt
         WHERE intent_key = @intentKey AND status = 'pending'`
      )
      .run({
        intentKey: input.intentKey,
        status: input.status ?? "manual_review",
        reason: input.reason.slice(0, 2048),
        observedRemoteHeadSha: input.observedRemoteHeadSha ?? null,
        resolvedAt,
      });
    return result.changes === 1;
  }
}
