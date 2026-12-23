import type Database from "better-sqlite3";
import { RUNNER_JOB_TYPE, type RunnerJob, type RunnerJobStatus } from "@/lib/runner/types";

interface RunnerJobRow {
  id: number;
  job_key: string;
  job_type: string;
  pr_number: number;
  head_sha: string;
  status: string;
  outcome: string | null;
  attempts: number;
  max_attempts: number;
  available_at: string;
  last_error: string | null;
  omega_run_id: string | null;
  workspace_id: string | null;
  claimed_by: string | null;
  claimed_at: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

function mapRow(row: RunnerJobRow | undefined): RunnerJob | null {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    jobKey: row.job_key,
    jobType: row.job_type,
    prNumber: row.pr_number,
    headSha: row.head_sha,
    status: row.status as RunnerJobStatus,
    outcome: row.outcome,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    availableAt: row.available_at,
    lastError: row.last_error,
    omegaRunId: row.omega_run_id,
    workspaceId: row.workspace_id,
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at,
    leaseExpiresAt: row.lease_expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

/** Stable deduplication key: one job per PR head SHA and job type. */
export function createJobKey(
  jobType: string,
  prNumber: number,
  headSha: string
): string {
  return `${jobType}:${prNumber}:${headSha}`;
}

/** Exponential retry backoff for a job that just failed its Nth attempt. */
export function computeJobBackoffMs(
  attempts: number,
  baseMs: number,
  maxMs: number
): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

export interface EnqueueJobInput {
  prNumber: number;
  headSha: string;
  jobType?: string;
  maxAttempts: number;
  now: string;
  availableAt?: string;
}

export interface EnqueueJobResult {
  job: RunnerJob;
  created: boolean;
}

export interface ClaimJobInput {
  ownerId: string;
  now: string;
  leaseMs: number;
}

export interface CompleteJobInput {
  id: number;
  outcome: string;
  omegaRunId?: string | null;
  workspaceId?: string | null;
  now: string;
}

export interface FailJobInput {
  id: number;
  error: string;
  now: string;
  nowMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
}

export class RunnerJobQueue {
  constructor(private readonly db: Database.Database) {}

  /**
   * Enqueues a job keyed by (job type, PR, head SHA). Existing keys are
   * never duplicated; older pending jobs for the same PR (a different head
   * SHA) are cancelled so a new push never queues a duplicate fix.
   */
  enqueueIfMissing(input: EnqueueJobInput): EnqueueJobResult {
    const jobType = input.jobType ?? RUNNER_JOB_TYPE;
    const jobKey = createJobKey(jobType, input.prNumber, input.headSha);
    const availableAt = input.availableAt ?? input.now;
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE runner_jobs
           SET status = 'cancelled',
               outcome = 'superseded_by_new_head',
               completed_at = @now,
               updated_at = @now
           WHERE pr_number = @prNumber
             AND status = 'pending'
             AND job_key <> @jobKey`
        )
        .run({ prNumber: input.prNumber, jobKey, now: input.now });

      const inserted = this.db
        .prepare(
          `INSERT INTO runner_jobs (
             job_key, job_type, pr_number, head_sha, status, outcome,
             attempts, max_attempts, available_at, last_error,
             created_at, updated_at
           ) VALUES (
             @jobKey, @jobType, @prNumber, @headSha, 'pending', NULL,
             0, @maxAttempts, @availableAt, NULL,
             @now, @now
           )
           ON CONFLICT(job_key) DO NOTHING`
        )
        .run({
          jobKey,
          jobType,
          prNumber: input.prNumber,
          headSha: input.headSha,
          maxAttempts: input.maxAttempts,
          availableAt,
          now: input.now,
        });
      return inserted.changes === 1;
    });
    const created = tx.immediate();
    const job = this.findByKey(jobKey);
    if (!job) {
      throw new Error(`Failed to read back runner job ${jobKey}`);
    }
    return { job, created };
  }

  findByKey(jobKey: string): RunnerJob | null {
    const row = this.db
      .prepare("SELECT * FROM runner_jobs WHERE job_key = ?")
      .get(jobKey) as RunnerJobRow | undefined;
    return mapRow(row);
  }

  findById(id: number): RunnerJob | null {
    const row = this.db
      .prepare("SELECT * FROM runner_jobs WHERE id = ?")
      .get(id) as RunnerJobRow | undefined;
    return mapRow(row);
  }

  /**
   * Atomically claims the next due job. Per-PR serialization is enforced in
   * SQL: a PR with a still-leased running job is never claimed again, even
   * from another process sharing the same database.
   */
  claimNext(input: ClaimJobInput): RunnerJob | null {
    const leaseExpiresAt = new Date(
      Date.parse(input.now) + input.leaseMs
    ).toISOString();
    const tx = this.db.transaction(() => {
      const candidate = this.db
        .prepare(
          `SELECT * FROM runner_jobs
           WHERE status = 'pending'
             AND available_at <= @now
             AND pr_number NOT IN (
               SELECT pr_number FROM runner_jobs
               WHERE status = 'running'
                 AND lease_expires_at > @now
             )
           ORDER BY available_at ASC, id ASC
           LIMIT 1`
        )
        .get({ now: input.now }) as RunnerJobRow | undefined;
      if (!candidate) {
        return null;
      }
      const updated = this.db
        .prepare(
          `UPDATE runner_jobs
           SET status = 'running',
               claimed_by = @ownerId,
               claimed_at = @now,
               lease_expires_at = @leaseExpiresAt,
               attempts = attempts + 1,
               updated_at = @now
           WHERE id = @id AND status = 'pending'`
        )
        .run({
          id: candidate.id,
          ownerId: input.ownerId,
          now: input.now,
          leaseExpiresAt,
        });
      if (updated.changes !== 1) {
        return null;
      }
      const claimed = this.db
        .prepare("SELECT * FROM runner_jobs WHERE id = ?")
        .get(candidate.id) as RunnerJobRow | undefined;
      return mapRow(claimed);
    });
    return tx.immediate();
  }

  /** Marks a running job succeeded. Never touches another owner's claim. */
  complete(input: CompleteJobInput): boolean {
    const result = this.db
      .prepare(
        `UPDATE runner_jobs
         SET status = 'succeeded',
             outcome = @outcome,
             omega_run_id = COALESCE(@omegaRunId, omega_run_id),
             workspace_id = COALESCE(@workspaceId, workspace_id),
             last_error = NULL,
             completed_at = @now,
             updated_at = @now
         WHERE id = @id AND status = 'running'`
      )
      .run({
        id: input.id,
        outcome: input.outcome,
        omegaRunId: input.omegaRunId ?? null,
        workspaceId: input.workspaceId ?? null,
        now: input.now,
      });
    return result.changes === 1;
  }

  /**
   * Records a failed attempt. The attempt counter was already incremented at
   * claim time; when the attempt cap is reached the job becomes terminal
   * ('exhausted'), otherwise it is rescheduled with exponential backoff.
   */
  fail(input: FailJobInput): RunnerJob | null {
    const job = this.findById(input.id);
    if (!job || job.status !== "running") {
      return null;
    }
    if (job.attempts >= job.maxAttempts) {
      this.db
        .prepare(
          `UPDATE runner_jobs
           SET status = 'exhausted',
               outcome = 'attempt_cap',
               last_error = @error,
               claimed_by = NULL,
               claimed_at = NULL,
               lease_expires_at = NULL,
               completed_at = @now,
               updated_at = @now
           WHERE id = @id AND status = 'running'`
        )
        .run({ id: input.id, error: input.error.slice(0, 2048), now: input.now });
    } else {
      const backoffMs = computeJobBackoffMs(
        job.attempts,
        input.backoffBaseMs,
        input.backoffMaxMs
      );
      const retryAt = new Date(input.nowMs + backoffMs).toISOString();
      this.db
        .prepare(
          `UPDATE runner_jobs
           SET status = 'pending',
               available_at = @retryAt,
               last_error = @error,
               claimed_by = NULL,
               claimed_at = NULL,
               lease_expires_at = NULL,
               updated_at = @now
           WHERE id = @id AND status = 'running'`
        )
        .run({
          id: input.id,
          retryAt,
          error: input.error.slice(0, 2048),
          now: input.now,
        });
    }
    return this.findById(input.id);
  }

  /**
   * Terminal failure for a job that exceeded its execution budget. The
   * abandoned workflow is left to Task 6.2 reconciliation; the runner never
   * auto-retries it (duplicate-fix / duplicate-push safety).
   */
  failBudgetExceeded(input: { id: number; error: string; now: string }): RunnerJob | null {
    const result = this.db
      .prepare(
        `UPDATE runner_jobs
         SET status = 'failed',
             outcome = 'budget_exceeded',
             last_error = @error,
             claimed_by = NULL,
             claimed_at = NULL,
             lease_expires_at = NULL,
             completed_at = @now,
             updated_at = @now
         WHERE id = @id AND status = 'running'`
      )
      .run({ id: input.id, error: input.error.slice(0, 2048), now: input.now });
    if (result.changes !== 1) {
      return null;
    }
    return this.findById(input.id);
  }

  /**
   * Startup recovery for jobs whose owning process died: expired leases are
   * returned to pending (while attempts remain) or marked exhausted. Running
   * jobs with a fresh lease are left untouched.
   */
  recoverExpiredLeases(now: string): number {
    const tx = this.db.transaction(() => {
      const rescheduled = this.db
        .prepare(
          `UPDATE runner_jobs
           SET status = 'pending',
               available_at = @now,
               claimed_by = NULL,
               claimed_at = NULL,
               lease_expires_at = NULL,
               last_error = COALESCE(last_error, 'lease_expired'),
               updated_at = @now
           WHERE status = 'running'
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= @now
             AND attempts < max_attempts`
        )
        .run({ now });
      const exhausted = this.db
        .prepare(
          `UPDATE runner_jobs
           SET status = 'exhausted',
               outcome = 'attempt_cap',
               claimed_by = NULL,
               claimed_at = NULL,
               lease_expires_at = NULL,
               last_error = COALESCE(last_error, 'lease_expired'),
               completed_at = @now,
               updated_at = @now
           WHERE status = 'running'
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= @now
             AND attempts >= max_attempts`
        )
        .run({ now });
      return rescheduled.changes + exhausted.changes;
    });
    return tx.immediate();
  }

  counts(): Record<RunnerJobStatus, number> {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM runner_jobs GROUP BY status")
      .all() as Array<{ status: string; count: number }>;
    const counts: Record<RunnerJobStatus, number> = {
      pending: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      exhausted: 0,
      cancelled: 0,
    };
    for (const row of rows) {
      if (row.status in counts) {
        counts[row.status as RunnerJobStatus] = row.count;
      }
    }
    return counts;
  }

  /** Non-terminal jobs for a PR (pending or running), oldest first. */
  listActiveByPr(prNumber: number): RunnerJob[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM runner_jobs
         WHERE pr_number = @prNumber
           AND status IN ('pending', 'running')
         ORDER BY id ASC`
      )
      .all({ prNumber }) as RunnerJobRow[];
    return rows.map((row) => mapRow(row)!).filter((job): job is RunnerJob => job !== null);
  }

  /** PR numbers that already have a pending or running job. */
  listActivePrNumbers(): Set<number> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT pr_number FROM runner_jobs
         WHERE status IN ('pending', 'running')`
      )
      .all() as Array<{ pr_number: number }>;
    return new Set(rows.map((row) => row.pr_number));
  }
}