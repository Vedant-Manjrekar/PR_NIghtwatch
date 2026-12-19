import type Database from "better-sqlite3";
import type {
  ExtractedLogFile,
  LogsFetchStatus,
  NormalizedCiStatus,
  WorkflowRunRecord,
} from "@/types/domain";

interface WorkflowRunRow {
  id: number;
  pr_number: number;
  github_run_id: number;
  head_sha: string;
  name: string;
  workflow_id: number | null;
  run_number: number | null;
  run_attempt: number | null;
  event: string | null;
  status: string;
  conclusion: string | null;
  normalized_status: NormalizedCiStatus;
  html_url: string;
  logs_url: string | null;
  logs_status: LogsFetchStatus;
  logs_files_json: string | null;
  logs_total_bytes: number;
  logs_truncated: number;
  logs_error: string | null;
  logs_fetched_at: string | null;
  created_at: string;
  updated_at: string;
  synced_at: string;
}

export interface UpsertWorkflowRunInput {
  prNumber: number;
  githubRunId: number;
  headSha: string;
  name: string;
  workflowId: number | null;
  runNumber: number | null;
  runAttempt: number | null;
  event: string | null;
  status: string;
  conclusion: string | null;
  normalizedStatus: NormalizedCiStatus;
  htmlUrl: string;
  logsUrl: string | null;
  createdAt: string;
  updatedAt: string;
  syncedAt: string;
}

export interface UpdateWorkflowRunLogsInput {
  logsStatus: LogsFetchStatus;
  logsFiles: ExtractedLogFile[];
  logsTotalBytes: number;
  logsTruncated: boolean;
  logsError: string | null;
  logsFetchedAt: string;
}

function parseLogsFiles(rawJson: string | null): ExtractedLogFile[] {
  if (!rawJson) {
    return [];
  }
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed) ? (parsed as ExtractedLogFile[]) : [];
  } catch {
    return [];
  }
}

function mapRow(row: WorkflowRunRow): WorkflowRunRecord {
  return {
    id: row.id,
    prNumber: row.pr_number,
    githubRunId: row.github_run_id,
    headSha: row.head_sha,
    name: row.name,
    workflowId: row.workflow_id,
    runNumber: row.run_number,
    runAttempt: row.run_attempt,
    event: row.event,
    status: row.status,
    conclusion: row.conclusion,
    normalizedStatus: row.normalized_status,
    htmlUrl: row.html_url,
    logsUrl: row.logs_url,
    logsStatus: row.logs_status,
    logsFiles: parseLogsFiles(row.logs_files_json),
    logsTotalBytes: row.logs_total_bytes,
    logsTruncated: row.logs_truncated === 1,
    logsError: row.logs_error,
    logsFetchedAt: row.logs_fetched_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    syncedAt: row.synced_at,
  };
}

export class WorkflowRunsRepository {
  constructor(private readonly db: Database.Database) {}

  findByPrNumber(prNumber: number, headSha?: string): WorkflowRunRecord[] {
    const rows = headSha
      ? (this.db
          .prepare(
            `SELECT * FROM workflow_runs
             WHERE pr_number = ? AND head_sha = ?
             ORDER BY created_at DESC, github_run_id DESC`
          )
          .all(prNumber, headSha) as WorkflowRunRow[])
      : (this.db
          .prepare(
            `SELECT * FROM workflow_runs
             WHERE pr_number = ?
             ORDER BY created_at DESC, github_run_id DESC`
          )
          .all(prNumber) as WorkflowRunRow[]);

    return rows.map(mapRow);
  }

  findByGithubRunId(githubRunId: number): WorkflowRunRecord | null {
    const row = this.db
      .prepare("SELECT * FROM workflow_runs WHERE github_run_id = ? ORDER BY id DESC LIMIT 1")
      .get(githubRunId) as WorkflowRunRow | undefined;
    return row ? mapRow(row) : null;
  }

  countByPrNumbers(prNumbers: number[], headShasByPr: Map<number, string>): Map<number, number> {
    const counts = new Map<number, number>();
    if (prNumbers.length === 0) {
      return counts;
    }

    const placeholders = prNumbers.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT pr_number, head_sha, COUNT(*) as count
         FROM workflow_runs
         WHERE pr_number IN (${placeholders})
         GROUP BY pr_number, head_sha`
      )
      .all(...prNumbers) as Array<{ pr_number: number; head_sha: string; count: number }>;

    for (const row of rows) {
      if (headShasByPr.get(row.pr_number) === row.head_sha) {
        counts.set(row.pr_number, row.count);
      }
    }
    return counts;
  }

  upsertMany(runs: UpsertWorkflowRunInput[]): void {
    if (runs.length === 0) {
      return;
    }

    const stmt = this.db.prepare(
      `INSERT INTO workflow_runs (
        pr_number, github_run_id, head_sha, name, workflow_id,
        run_number, run_attempt, event, status, conclusion,
        normalized_status, html_url, logs_url, created_at, updated_at, synced_at
      ) VALUES (
        @prNumber, @githubRunId, @headSha, @name, @workflowId,
        @runNumber, @runAttempt, @event, @status, @conclusion,
        @normalizedStatus, @htmlUrl, @logsUrl, @createdAt, @updatedAt, @syncedAt
      )
      ON CONFLICT(pr_number, github_run_id) DO UPDATE SET
        head_sha = excluded.head_sha,
        name = excluded.name,
        workflow_id = excluded.workflow_id,
        run_number = excluded.run_number,
        run_attempt = excluded.run_attempt,
        event = excluded.event,
        status = excluded.status,
        conclusion = excluded.conclusion,
        normalized_status = excluded.normalized_status,
        html_url = excluded.html_url,
        logs_url = excluded.logs_url,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        synced_at = excluded.synced_at`
    );

    for (const run of runs) {
      stmt.run(run);
    }
  }

  updateLogs(githubRunId: number, input: UpdateWorkflowRunLogsInput): WorkflowRunRecord | null {
    this.db
      .prepare(
        `UPDATE workflow_runs
         SET logs_status = @logsStatus,
             logs_files_json = @logsFilesJson,
             logs_total_bytes = @logsTotalBytes,
             logs_truncated = @logsTruncated,
             logs_error = @logsError,
             logs_fetched_at = @logsFetchedAt
         WHERE github_run_id = @githubRunId`
      )
      .run({
        githubRunId,
        logsStatus: input.logsStatus,
        logsFilesJson: JSON.stringify(input.logsFiles),
        logsTotalBytes: input.logsTotalBytes,
        logsTruncated: input.logsTruncated ? 1 : 0,
        logsError: input.logsError,
        logsFetchedAt: input.logsFetchedAt,
      });

    return this.findByGithubRunId(githubRunId);
  }
}
