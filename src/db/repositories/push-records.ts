import type Database from "better-sqlite3";

export type PushApprovalDecision = "approved" | "rejected";
export type PushExecutionStatus = "pushed" | "rejected" | "failed";

interface PushApprovalRow {
  id: number;
  omega_run_id: string;
  approval_id: string;
  pr_number: number;
  workspace_id: string | null;
  head_branch: string | null;
  base_branch: string | null;
  head_sha: string | null;
  decision: PushApprovalDecision;
  approved_by: string | null;
  reason: string | null;
  decided_at: string;
}

interface PushExecutionRow {
  id: number;
  pr_number: number;
  workspace_id: string;
  omega_run_id: string | null;
  approval_record_id: number | null;
  head_branch: string;
  base_branch: string;
  original_head_sha: string;
  pushed_commit_sha: string | null;
  status: PushExecutionStatus;
  autonomous: number;
  commit_message: string | null;
  modified_files_json: string;
  error_message: string | null;
  intent_key: string | null;
  created_at: string;
}

export interface PersistedPushApproval {
  id: number;
  omegaRunId: string;
  approvalId: string;
  prNumber: number;
  workspaceId: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  headSha: string | null;
  decision: PushApprovalDecision;
  approvedBy: string | null;
  reason: string | null;
  decidedAt: string;
}

export interface PersistedPushExecution {
  id: number;
  prNumber: number;
  workspaceId: string;
  omegaRunId: string | null;
  approvalRecordId: number | null;
  headBranch: string;
  baseBranch: string;
  originalHeadSha: string;
  pushedCommitSha: string | null;
  status: PushExecutionStatus;
  autonomous: boolean;
  commitMessage: string | null;
  modifiedFiles: string[];
  errorMessage: string | null;
  intentKey: string | null;
  createdAt: string;
}

function mapApprovalRow(row: PushApprovalRow): PersistedPushApproval {
  return {
    id: row.id,
    omegaRunId: row.omega_run_id,
    approvalId: row.approval_id,
    prNumber: row.pr_number,
    workspaceId: row.workspace_id,
    headBranch: row.head_branch,
    baseBranch: row.base_branch,
    headSha: row.head_sha,
    decision: row.decision,
    approvedBy: row.approved_by,
    reason: row.reason,
    decidedAt: row.decided_at,
  };
}

function mapExecutionRow(row: PushExecutionRow): PersistedPushExecution {
  return {
    id: row.id,
    prNumber: row.pr_number,
    workspaceId: row.workspace_id,
    omegaRunId: row.omega_run_id,
    approvalRecordId: row.approval_record_id,
    headBranch: row.head_branch,
    baseBranch: row.base_branch,
    originalHeadSha: row.original_head_sha,
    pushedCommitSha: row.pushed_commit_sha,
    status: row.status,
    autonomous: row.autonomous === 1,
    commitMessage: row.commit_message,
    modifiedFiles: JSON.parse(row.modified_files_json) as string[],
    errorMessage: row.error_message,
    intentKey: row.intent_key,
    createdAt: row.created_at,
  };
}

export class PushRecordsRepository {
  constructor(private readonly db: Database.Database) {}

  recordApproval(input: {
    omegaRunId: string;
    approvalId: string;
    prNumber: number;
    workspaceId?: string | null;
    headBranch?: string | null;
    baseBranch?: string | null;
    headSha?: string | null;
    decision: PushApprovalDecision;
    approvedBy?: string | null;
    reason?: string | null;
    decidedAt?: string;
  }): PersistedPushApproval {
    const decidedAt = input.decidedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO push_approvals (
          omega_run_id, approval_id, pr_number, workspace_id,
          head_branch, base_branch, head_sha, decision,
          approved_by, reason, decided_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(omega_run_id, approval_id) DO UPDATE SET
          workspace_id = COALESCE(excluded.workspace_id, push_approvals.workspace_id),
          head_branch = COALESCE(excluded.head_branch, push_approvals.head_branch),
          base_branch = COALESCE(excluded.base_branch, push_approvals.base_branch),
          head_sha = COALESCE(excluded.head_sha, push_approvals.head_sha),
          decision = excluded.decision,
          approved_by = excluded.approved_by,
          reason = excluded.reason,
          decided_at = excluded.decided_at`
      )
      .run(
        input.omegaRunId,
        input.approvalId,
        input.prNumber,
        input.workspaceId ?? null,
        input.headBranch ?? null,
        input.baseBranch ?? null,
        input.headSha ?? null,
        input.decision,
        input.approvedBy ?? null,
        input.reason ?? null,
        decidedAt
      );

    const record = this.findApprovalByRunAndId(input.omegaRunId, input.approvalId);
    if (!record) {
      throw new Error("Failed to read back push approval audit record");
    }
    return record;
  }

  findApprovalByRunAndId(
    omegaRunId: string,
    approvalId: string
  ): PersistedPushApproval | null {
    const row = this.db
      .prepare(
        `SELECT * FROM push_approvals
         WHERE omega_run_id = ? AND approval_id = ?
         LIMIT 1`
      )
      .get(omegaRunId, approvalId) as PushApprovalRow | undefined;

    return row ? mapApprovalRow(row) : null;
  }

  recordExecution(input: {
    prNumber: number;
    workspaceId: string;
    omegaRunId?: string | null;
    approvalRecordId?: number | null;
    headBranch: string;
    baseBranch: string;
    originalHeadSha: string;
    pushedCommitSha?: string | null;
    status: PushExecutionStatus;
    autonomous: boolean;
    commitMessage?: string | null;
    modifiedFiles: string[];
    errorMessage?: string | null;
    createdAt?: string;
    intentKey?: string | null;
  }): PersistedPushExecution {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const intentKey = input.intentKey?.trim() || null;

    if (intentKey) {
      const existing = this.findExecutionByIntentKey(intentKey);
      if (existing) {
        return existing;
      }
    }

    const insert = this.db.transaction(() => {
      try {
        return this.db
          .prepare(
            `INSERT INTO push_executions (
              pr_number, workspace_id, omega_run_id, approval_record_id,
              head_branch, base_branch, original_head_sha, pushed_commit_sha,
              status, autonomous, commit_message, modified_files_json,
              error_message, intent_key, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            input.prNumber,
            input.workspaceId,
            input.omegaRunId ?? null,
            input.approvalRecordId ?? null,
            input.headBranch,
            input.baseBranch,
            input.originalHeadSha,
            input.pushedCommitSha ?? null,
            input.status,
            input.autonomous ? 1 : 0,
            input.commitMessage ?? null,
            JSON.stringify(input.modifiedFiles),
            input.errorMessage ?? null,
            intentKey,
            createdAt
          );
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
          return null;
        }
        throw error;
      }
    });

    const result = insert.immediate();
    if (!result && intentKey) {
      const existing = this.findExecutionByIntentKey(intentKey);
      if (existing) {
        return existing;
      }
    }

    const row = result
      ? (this.db
          .prepare("SELECT * FROM push_executions WHERE id = ?")
          .get(Number(result.lastInsertRowid)) as PushExecutionRow | undefined)
      : undefined;

    if (!row) {
      throw new Error("Failed to read back push execution audit record");
    }

    return mapExecutionRow(row);
  }

  findExecutionByIntentKey(intentKey: string): PersistedPushExecution | null {
    const row = this.db
      .prepare("SELECT * FROM push_executions WHERE intent_key = ? LIMIT 1")
      .get(intentKey) as PushExecutionRow | undefined;
    return row ? mapExecutionRow(row) : null;
  }

  listExecutionsByOmegaRunId(omegaRunId: string): PersistedPushExecution[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM push_executions WHERE omega_run_id = ? ORDER BY id ASC"
      )
      .all(omegaRunId) as PushExecutionRow[];
    return rows.map(mapExecutionRow);
  }

  listExecutionsByApprovalRecordId(approvalRecordId: number): PersistedPushExecution[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM push_executions WHERE approval_record_id = ? ORDER BY id ASC"
      )
      .all(approvalRecordId) as PushExecutionRow[];
    return rows.map(mapExecutionRow);
  }

  listApprovalsByOmegaRunId(omegaRunId: string): PersistedPushApproval[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM push_approvals WHERE omega_run_id = ? ORDER BY id ASC"
      )
      .all(omegaRunId) as PushApprovalRow[];
    return rows.map(mapApprovalRow);
  }

  findLatestExecutionByPrAndWorkspace(
    prNumber: number,
    workspaceId: string
  ): PersistedPushExecution | null {
    const row = this.db
      .prepare(
        `SELECT * FROM push_executions
         WHERE pr_number = ? AND workspace_id = ?
         ORDER BY id DESC
         LIMIT 1`
      )
      .get(prNumber, workspaceId) as PushExecutionRow | undefined;

    return row ? mapExecutionRow(row) : null;
  }

  listApprovalsByPrNumber(prNumber: number, limit = 20): PersistedPushApproval[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM push_approvals
         WHERE pr_number = ?
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(prNumber, limit) as PushApprovalRow[];
    return rows.map(mapApprovalRow);
  }

  listExecutionsByPrNumber(prNumber: number, limit = 20): PersistedPushExecution[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM push_executions
         WHERE pr_number = ?
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(prNumber, limit) as PushExecutionRow[];
    return rows.map(mapExecutionRow);
  }
}
