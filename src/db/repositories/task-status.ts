import type Database from "better-sqlite3";
import type { TaskProcessingStatus, TaskStatusRecord } from "@/types/domain";

interface TaskStatusRow {
  id: number;
  pr_number: number;
  task_type: string;
  status: TaskProcessingStatus;
  summary: string | null;
  error_message: string | null;
  attempts: number;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UpsertTaskStatusInput {
  prNumber: number;
  taskType: string;
  status: TaskProcessingStatus;
  summary?: string | null;
  errorMessage?: string | null;
  now?: string;
}

function mapRow(row: TaskStatusRow): TaskStatusRecord {
  return {
    id: row.id,
    prNumber: row.pr_number,
    taskType: row.task_type,
    status: row.status,
    summary: row.summary,
    errorMessage: row.error_message,
    attempts: row.attempts,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class TaskStatusRepository {
  constructor(private readonly db: Database.Database) {}

  findByPrNumber(prNumber: number): TaskStatusRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM task_status WHERE pr_number = ? ORDER BY task_type ASC")
      .all(prNumber) as TaskStatusRow[];
    return rows.map(mapRow);
  }

  findOne(prNumber: number, taskType = "pr_analysis"): TaskStatusRecord | null {
    const row = this.db
      .prepare("SELECT * FROM task_status WHERE pr_number = ? AND task_type = ?")
      .get(prNumber, taskType) as TaskStatusRow | undefined;
    return row ? mapRow(row) : null;
  }

  findLatestByPrNumbers(prNumbers: number[], taskType = "pr_analysis"): Map<number, TaskStatusRecord> {
    const map = new Map<number, TaskStatusRecord>();
    if (prNumbers.length === 0) {
      return map;
    }

    const placeholders = prNumbers.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM task_status
         WHERE task_type = ? AND pr_number IN (${placeholders})`
      )
      .all(taskType, ...prNumbers) as TaskStatusRow[];

    for (const row of rows) {
      map.set(row.pr_number, mapRow(row));
    }
    return map;
  }

  ensureForPrSync(prNumber: number, headShaChanged: boolean, now: string): TaskStatusRecord {
    const existing = this.findOne(prNumber, "pr_analysis");

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO task_status (
            pr_number, task_type, status, summary, error_message,
            attempts, started_at, completed_at, created_at, updated_at
          ) VALUES (?, 'pr_analysis', 'pending', NULL, NULL, 0, NULL, NULL, ?, ?)`
        )
        .run(prNumber, now, now);
      return this.findOne(prNumber, "pr_analysis")!;
    }

    if (headShaChanged && existing.status !== "pending") {
      this.db
        .prepare(
          `UPDATE task_status
           SET status = 'pending',
               summary = NULL,
               error_message = NULL,
               started_at = NULL,
               completed_at = NULL,
               updated_at = ?
           WHERE pr_number = ? AND task_type = 'pr_analysis'`
        )
        .run(now, prNumber);
      return this.findOne(prNumber, "pr_analysis")!;
    }

    return existing;
  }

  upsertStatus(input: UpsertTaskStatusInput): TaskStatusRecord {
    const now = input.now ?? new Date().toISOString();
    const existing = this.findOne(input.prNumber, input.taskType);

    const isStarting = input.status === "in_progress";
    const isTerminal =
      input.status === "completed" ||
      input.status === "failed" ||
      input.status === "skipped";

    const attempts = existing
      ? isStarting
        ? existing.attempts + 1
        : existing.attempts
      : isStarting
        ? 1
        : 0;

    const startedAt = isStarting
      ? now
      : existing?.startedAt ?? (isTerminal ? now : null);

    const completedAt = isTerminal ? now : input.status === "pending" || isStarting ? null : existing?.completedAt ?? null;

    const summary =
      input.summary !== undefined ? input.summary : existing?.summary ?? null;
    const errorMessage =
      input.errorMessage !== undefined
        ? input.errorMessage
        : input.status === "completed" || input.status === "pending" || input.status === "in_progress"
          ? null
          : existing?.errorMessage ?? null;

    this.db
      .prepare(
        `INSERT INTO task_status (
          pr_number, task_type, status, summary, error_message,
          attempts, started_at, completed_at, created_at, updated_at
        ) VALUES (
          @prNumber, @taskType, @status, @summary, @errorMessage,
          @attempts, @startedAt, @completedAt, @createdAt, @updatedAt
        )
        ON CONFLICT(pr_number, task_type) DO UPDATE SET
          status = excluded.status,
          summary = excluded.summary,
          error_message = excluded.error_message,
          attempts = excluded.attempts,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at,
          updated_at = excluded.updated_at`
      )
      .run({
        prNumber: input.prNumber,
        taskType: input.taskType,
        status: input.status,
        summary,
        errorMessage,
        attempts,
        startedAt,
        completedAt,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });

    return this.findOne(input.prNumber, input.taskType)!;
  }
}
