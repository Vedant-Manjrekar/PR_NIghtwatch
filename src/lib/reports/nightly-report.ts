import type Database from "better-sqlite3";
import {
  NightlyReportsRepository,
  type NightlyDecisionItem,
  type NightlyFailedVerificationItem,
  type NightlyPendingApprovalItem,
  type NightlyReportGenerationSource,
  type NightlyReportRecord,
  type NightlyReportSummary,
} from "@/db/repositories/nightly-reports";
import type { AppConfig } from "@/config/env";
import {
  addCalendarDays,
  dayBoundsInTimezone,
  isReportDate,
  mostRecentCompletedReportDate,
  resolveReportTimezone,
} from "@/lib/reports/time";

/** Itemization caps keep summary_json bounded without losing headline truth. */
const MAX_ITEMS = 100;
const MAX_ERROR_CHARS = 300;

function truncateError(message: string | null | undefined): string | null {
  if (!message) return null;
  const trimmed = message.trim();
  if (!trimmed) return null;
  return trimmed.length > MAX_ERROR_CHARS
    ? `${trimmed.slice(0, MAX_ERROR_CHARS)}…`
    : trimmed;
}

/** All stored timestamps are ISO-8601 UTC, so lexicographic bounds are exact. */
function countWhere(
  db: Database.Database,
  sql: string,
  params: Record<string, string | number>
): number {
  const row = db.prepare(sql).get(params) as { count: number } | undefined;
  return row?.count ?? 0;
}

function repositoryIdentity(
  db: Database.Database,
  config?: Pick<AppConfig, "githubOwner" | "githubRepo">
): { owner: string; repo: string } {
  if (config?.githubOwner && config.githubRepo) {
    return { owner: config.githubOwner, repo: config.githubRepo };
  }
  const row = db
    .prepare(
      "SELECT owner, repo FROM pull_requests ORDER BY updated_at DESC LIMIT 1"
    )
    .get() as { owner: string; repo: string } | undefined;
  return row ? { owner: row.owner, repo: row.repo } : { owner: "", repo: "" };
}

export interface BuildSummaryInput {
  periodStart: string;
  periodEnd: string;
  config?: Pick<AppConfig, "githubOwner" | "githubRepo">;
}

/**
 * Builds the nightly summary exclusively from persisted records
 * (monitoring_events, investigation_reports, verification_reports,
 * orchestration_runs/events, push_approvals, push_executions, runner_jobs,
 * monitoring_runs). Nothing is estimated: a run paused at the approval gate
 * is reported as awaiting approval and never as a pushed fix.
 */
export function buildNightlySummary(
  db: Database.Database,
  input: BuildSummaryInput
): NightlyReportSummary {
  const { periodStart, periodEnd } = input;
  const bounds = { start: periodStart, end: periodEnd };

  // -- Repository activity -------------------------------------------------
  const prsTracked = countWhere(db, "SELECT COUNT(*) AS count FROM pull_requests", {});
  const prsWithMonitoringActivity = countWhere(
    db,
    `SELECT COUNT(DISTINCT pr_number) AS count FROM monitoring_events
     WHERE created_at >= @start AND created_at < @end`,
    bounds
  );
  const newPrsDetected = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM monitoring_events
     WHERE event_type = 'new_pr' AND created_at >= @start AND created_at < @end`,
    bounds
  );
  const newFailuresDetected = countWhere(
    db,
    `SELECT COUNT(DISTINCT pr_number) AS count FROM monitoring_events
     WHERE event_type = 'ci_failure' AND created_at >= @start AND created_at < @end`,
    bounds
  );
  const prsInvestigated = countWhere(
    db,
    `SELECT COUNT(DISTINCT pr_number) AS count FROM investigation_reports
     WHERE created_at >= @start AND created_at < @end`,
    bounds
  );
  const fixesProposed = countWhere(
    db,
    `SELECT COUNT(DISTINCT pr_number) AS count FROM verification_reports
     WHERE created_at >= @start AND created_at < @end`,
    bounds
  );

  // -- Repair outcomes -----------------------------------------------------
  const fixesVerified = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM verification_reports
     WHERE overall_status = 'passed' AND created_at >= @start AND created_at < @end`,
    bounds
  );
  const fixesFailedVerification = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM verification_reports
     WHERE overall_status = 'failed' AND created_at >= @start AND created_at < @end`,
    bounds
  );
  const fixesInconclusive = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM verification_reports
     WHERE overall_status = 'inconclusive' AND created_at >= @start AND created_at < @end`,
    bounds
  );
  const approvalsRequested = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM orchestration_run_events
     WHERE event_type = 'approval_requested' AND created_at >= @start AND created_at < @end`,
    bounds
  );
  const fixesAwaitingApproval = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM orchestration_runs r
     WHERE r.status = 'waiting_approval'
       AND NOT EXISTS (
         SELECT 1 FROM push_executions pe
         WHERE pe.omega_run_id = r.omega_run_id AND pe.status = 'pushed'
       )
       AND NOT EXISTS (
         SELECT 1 FROM push_approvals pa
         WHERE pa.omega_run_id = r.omega_run_id
       )`,
    {}
  );
  const fixesPushed = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM push_executions
     WHERE status = 'pushed' AND created_at >= @start AND created_at < @end`,
    bounds
  );
  const pushesRejected = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM push_executions
     WHERE status = 'rejected' AND created_at >= @start AND created_at < @end`,
    bounds
  );
  const pushesFailed = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM push_executions
     WHERE status = 'failed' AND created_at >= @start AND created_at < @end`,
    bounds
  );
  const failedWorkflows = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM orchestration_runs
     WHERE status = 'failed'
       AND COALESCE(completed_at, last_transition_at) >= @start
       AND COALESCE(completed_at, last_transition_at) < @end`,
    bounds
  );
  const interruptedWorkflows = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM orchestration_runs
     WHERE status IN ('interrupted', 'stale')
       AND COALESCE(completed_at, last_transition_at) >= @start
       AND COALESCE(completed_at, last_transition_at) < @end`,
    bounds
  );

  // -- Human intervention --------------------------------------------------
  const approvalsGranted = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM push_approvals
     WHERE decision = 'approved' AND decided_at >= @start AND decided_at < @end`,
    bounds
  );
  const approvalsRejected = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM push_approvals
     WHERE decision = 'rejected' AND decided_at >= @start AND decided_at < @end`,
    bounds
  );

  const decisionRows = db
    .prepare(
      `SELECT a.id AS approval_record_id, a.omega_run_id, a.pr_number,
              p.title AS pr_title, a.decision, a.approved_by, a.reason,
              a.decided_at, a.head_sha, r.status AS run_status,
              (SELECT v.overall_status FROM verification_reports v
                WHERE v.pr_number = a.pr_number ORDER BY v.id DESC LIMIT 1)
                AS verification_status,
              e.status AS push_status, e.pushed_commit_sha, e.error_message AS push_error,
              e.autonomous AS push_autonomous, e.created_at AS push_created_at
       FROM push_approvals a
       LEFT JOIN pull_requests p ON p.pr_number = a.pr_number
       LEFT JOIN orchestration_runs r ON r.omega_run_id = a.omega_run_id
       LEFT JOIN push_executions e ON e.id = (
         SELECT MAX(e2.id) FROM push_executions e2 WHERE e2.approval_record_id = a.id
       )
       WHERE a.decided_at >= @start AND a.decided_at < @end
       ORDER BY a.decided_at DESC, a.id DESC
       LIMIT @limit`
    )
    .all({ ...bounds, limit: MAX_ITEMS }) as Array<Record<string, unknown>>;

  const decisions: NightlyDecisionItem[] = decisionRows.map((row) => ({
    approvalRecordId: Number(row.approval_record_id),
    omegaRunId: String(row.omega_run_id),
    prNumber: Number(row.pr_number),
    prTitle: (row.pr_title as string | null) ?? null,
    decision: row.decision as "approved" | "rejected",
    approvedBy: (row.approved_by as string | null) ?? null,
    reason: truncateError(row.reason as string | null),
    decidedAt: String(row.decided_at),
    headSha: (row.head_sha as string | null) ?? null,
    runStatus: (row.run_status as string | null) ?? null,
    verificationOverallStatus: (row.verification_status as string | null) ?? null,
    pushOutcome: row.push_status
      ? {
          status: row.push_status as "pushed" | "rejected" | "failed",
          pushedCommitSha: (row.pushed_commit_sha as string | null) ?? null,
          errorMessage: truncateError(row.push_error as string | null),
          autonomous: Number(row.push_autonomous) === 1,
          createdAt: String(row.push_created_at),
        }
      : null,
  }));

  const pendingRows = db
    .prepare(
      `SELECT r.omega_run_id, r.pr_number, p.title AS pr_title,
              r.last_transition_at AS waiting_since,
              (SELECT v.overall_status FROM verification_reports v
                WHERE v.pr_number = r.pr_number ORDER BY v.id DESC LIMIT 1)
                AS verification_status
       FROM orchestration_runs r
       LEFT JOIN pull_requests p ON p.pr_number = r.pr_number
       WHERE r.status = 'waiting_approval'
         AND NOT EXISTS (
           SELECT 1 FROM push_executions pe
           WHERE pe.omega_run_id = r.omega_run_id AND pe.status = 'pushed'
         )
         AND NOT EXISTS (
           SELECT 1 FROM push_approvals pa
           WHERE pa.omega_run_id = r.omega_run_id
         )
       ORDER BY r.last_transition_at ASC, r.id ASC
       LIMIT @limit`
    )
    .all({ limit: MAX_ITEMS }) as Array<Record<string, unknown>>;

  const pendingNow: NightlyPendingApprovalItem[] = pendingRows.map((row) => ({
    omegaRunId: String(row.omega_run_id),
    prNumber: row.pr_number === null ? null : Number(row.pr_number),
    prTitle: (row.pr_title as string | null) ?? null,
    waitingSince: (row.waiting_since as string | null) ?? null,
    verificationOverallStatus: (row.verification_status as string | null) ?? null,
  }));

  // -- Reliability ---------------------------------------------------------
  const jobRow = db
    .prepare(
      `SELECT
         COUNT(*) AS created,
         SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status = 'exhausted' THEN 1 ELSE 0 END) AS exhausted,
         SUM(CASE WHEN attempts > 1 THEN attempts - 1 ELSE 0 END) AS retries
       FROM runner_jobs
       WHERE created_at >= @start AND created_at < @end`
    )
    .get(bounds) as {
    created: number;
    succeeded: number | null;
    failed: number | null;
    exhausted: number | null;
    retries: number | null;
  };

  const recoveryRow = db
    .prepare(
      `SELECT
         SUM(CASE WHEN event_type = 'workflow_interrupted' THEN 1 ELSE 0 END) AS interrupted,
         SUM(CASE WHEN event_type = 'marked_stale' THEN 1 ELSE 0 END) AS stale,
         SUM(CASE WHEN event_type = 'workflow_resumed' THEN 1 ELSE 0 END) AS resumed
       FROM orchestration_run_events
       WHERE event_type IN ('workflow_interrupted', 'marked_stale', 'workflow_resumed')
         AND created_at >= @start AND created_at < @end`
    )
    .get(bounds) as {
    interrupted: number | null;
    stale: number | null;
    resumed: number | null;
  };

  const monitoringRunFailures = countWhere(
    db,
    `SELECT COUNT(*) AS count FROM monitoring_runs
     WHERE status = 'failed' AND started_at >= @start AND started_at < @end`,
    bounds
  );

  const lastSystemError = findLastSystemError(db, bounds);

  // -- Highlights ----------------------------------------------------------
  const pushedRows = db
    .prepare(
      `SELECT e.pr_number, p.title AS pr_title, e.workspace_id, e.omega_run_id,
              e.original_head_sha, e.pushed_commit_sha, e.autonomous,
              a.decision AS approval_decision, a.approved_by, a.decided_at,
              e.created_at AS pushed_at
       FROM push_executions e
       LEFT JOIN pull_requests p ON p.pr_number = e.pr_number
       LEFT JOIN push_approvals a ON a.id = e.approval_record_id
       WHERE e.status = 'pushed' AND e.created_at >= @start AND e.created_at < @end
       ORDER BY e.created_at DESC, e.id DESC
       LIMIT @limit`
    )
    .all({ ...bounds, limit: MAX_ITEMS }) as Array<Record<string, unknown>>;

  const pushedFixes = pushedRows.map((row) => ({
    prNumber: Number(row.pr_number),
    prTitle: (row.pr_title as string | null) ?? null,
    workspaceId: String(row.workspace_id),
    omegaRunId: (row.omega_run_id as string | null) ?? null,
    originalHeadSha: String(row.original_head_sha),
    pushedCommitSha: (row.pushed_commit_sha as string | null) ?? null,
    autonomous: Number(row.autonomous) === 1,
    approval: row.approval_decision
      ? {
          decision: String(row.approval_decision),
          approvedBy: (row.approved_by as string | null) ?? null,
          decidedAt: String(row.decided_at),
        }
      : null,
    pushedAt: String(row.pushed_at),
  }));

  const failedVerificationRows = db
    .prepare(
      `SELECT v.pr_number, p.title AS pr_title, v.workspace_id, v.overall_status,
              v.dependency_status, v.test_status, v.lint_status,
              v.fix_validation_status, v.created_at
       FROM verification_reports v
       LEFT JOIN pull_requests p ON p.pr_number = v.pr_number
       WHERE v.overall_status IN ('failed', 'inconclusive')
         AND v.created_at >= @start AND v.created_at < @end
       ORDER BY v.created_at DESC, v.id DESC
       LIMIT @limit`
    )
    .all({ ...bounds, limit: MAX_ITEMS }) as Array<Record<string, unknown>>;

  const failedVerifications: NightlyFailedVerificationItem[] =
    failedVerificationRows.map((row) => ({
      prNumber: Number(row.pr_number),
      prTitle: (row.pr_title as string | null) ?? null,
      workspaceId: String(row.workspace_id),
      overallStatus: String(row.overall_status),
      dependencyStatus: String(row.dependency_status),
      testStatus: String(row.test_status),
      lintStatus: String(row.lint_status),
      fixValidationStatus: String(row.fix_validation_status),
      createdAt: String(row.created_at),
    }));

  const failedWorkflowRows = db
    .prepare(
      `SELECT r.omega_run_id, r.pr_number, p.title AS pr_title,
              r.last_error_code, r.last_error_message,
              COALESCE(r.completed_at, r.last_transition_at) AS settled_at
       FROM orchestration_runs r
       LEFT JOIN pull_requests p ON p.pr_number = r.pr_number
       WHERE r.status = 'failed'
         AND COALESCE(r.completed_at, r.last_transition_at) >= @start
         AND COALESCE(r.completed_at, r.last_transition_at) < @end
       ORDER BY settled_at DESC, r.id DESC
       LIMIT @limit`
    )
    .all({ ...bounds, limit: MAX_ITEMS }) as Array<Record<string, unknown>>;

  return {
    version: 1,
    repository: repositoryIdentity(db, input.config),
    activity: {
      prsTracked,
      prsWithMonitoringActivity,
      newPrsDetected,
      newFailuresDetected,
      prsInvestigated,
      fixesProposed,
    },
    repairOutcomes: {
      fixesVerified,
      fixesFailedVerification,
      fixesInconclusive,
      approvalsRequested,
      fixesAwaitingApproval,
      fixesPushed,
      pushesRejected,
      pushesFailed,
      failedWorkflows,
      interruptedWorkflows,
    },
    humanIntervention: {
      approvalsRequested,
      approvalsGranted,
      approvalsRejected,
      waitingForHumanDecision: fixesAwaitingApproval,
      decisions,
      pendingNow,
    },
    reliability: {
      runnerJobsCreated: jobRow?.created ?? 0,
      runnerJobsSucceeded: jobRow?.succeeded ?? 0,
      runnerJobsFailed: jobRow?.failed ?? 0,
      runnerJobsExhausted: jobRow?.exhausted ?? 0,
      runnerJobRetries: jobRow?.retries ?? 0,
      runnerAvailability: null,
      recoveryEvents: {
        workflowInterrupted: recoveryRow?.interrupted ?? 0,
        markedStale: recoveryRow?.stale ?? 0,
        workflowResumed: recoveryRow?.resumed ?? 0,
      },
      monitoringRunFailures,
      lastSystemError,
    },
    highlights: {
      pushedFixes,
      failedVerifications,
      failedWorkflows: failedWorkflowRows.map((row) => ({
        omegaRunId: String(row.omega_run_id),
        prNumber: row.pr_number === null ? null : Number(row.pr_number),
        prTitle: (row.pr_title as string | null) ?? null,
        lastErrorCode: (row.last_error_code as string | null) ?? null,
        lastErrorMessage: truncateError(row.last_error_message as string | null),
        settledAt: String(row.settled_at),
      })),
    },
  };
}

function findLastSystemError(
  db: Database.Database,
  bounds: { start: string; end: string }
): NightlyReportSummary["reliability"]["lastSystemError"] {
  const monitoring = db
    .prepare(
      `SELECT error_message, started_at AS at FROM monitoring_runs
       WHERE status = 'failed' AND error_message IS NOT NULL
         AND started_at >= @start AND started_at < @end
       ORDER BY started_at DESC, id DESC LIMIT 1`
    )
    .get(bounds) as { error_message: string | null; at: string } | undefined;
  if (monitoring?.error_message) {
    return {
      source: "monitoring_runs",
      at: monitoring.at,
      message: truncateError(monitoring.error_message) as string,
    };
  }

  const job = db
    .prepare(
      `SELECT last_error, updated_at AS at FROM runner_jobs
       WHERE status IN ('failed', 'exhausted') AND last_error IS NOT NULL
         AND updated_at >= @start AND updated_at < @end
       ORDER BY updated_at DESC, id DESC LIMIT 1`
    )
    .get(bounds) as { last_error: string | null; at: string } | undefined;
  if (job?.last_error) {
    return {
      source: "runner_jobs",
      at: job.at,
      message: truncateError(job.last_error) as string,
    };
  }

  return null;
}

export interface GenerateNightlyReportInput {
  db: Database.Database;
  /** YYYY-MM-DD calendar date of the reporting day (in the reporting timezone). */
  reportDate: string;
  /** IANA timezone the report date is interpreted in. Defaults to system. */
  timezone?: string;
  /** ISO instant used as generated_at. Defaults to now. */
  nowIso?: string;
  source?: NightlyReportGenerationSource;
  config?: Pick<AppConfig, "githubOwner" | "githubRepo">;
}

export interface GenerateNightlyReportResult {
  created: boolean;
  record: NightlyReportRecord;
}

/**
 * Generates (or returns the existing) nightly report for one reporting day.
 * Idempotent: the UNIQUE report_date constraint guarantees at most one row
 * per period no matter how many times this is called.
 */
export function generateNightlyReport(
  input: GenerateNightlyReportInput
): GenerateNightlyReportResult {
  if (!isReportDate(input.reportDate)) {
    throw new Error(`Invalid report date: ${input.reportDate}`);
  }
  const timezone = resolveReportTimezone(input.timezone);
  const { periodStart, periodEnd } = dayBoundsInTimezone(input.reportDate, timezone);
  const generatedAt = input.nowIso ?? new Date().toISOString();
  const repo = new NightlyReportsRepository(input.db);

  const summary = buildNightlySummary(input.db, {
    periodStart,
    periodEnd,
    config: input.config,
  });

  const { inserted, record } = repo.insertIfMissing({
    reportDate: input.reportDate,
    timezone,
    periodStart,
    periodEnd,
    generatedAt,
    generationSource: input.source ?? "manual",
    summary,
  });
  return { created: inserted, record };
}

export interface EnsureRecentReportsInput {
  db: Database.Database;
  nowIso?: string;
  source?: NightlyReportGenerationSource;
  /** How many past days to backfill when schedules were missed. Default 7. */
  lookbackDays?: number;
  config?: AppConfig;
}

export interface EnsureRecentReportsResult {
  timezone: string;
  createdDates: string[];
  errors: string[];
}

/**
 * Generates reports for every missing completed day inside the lookback
 * window (oldest first). This is the missed-schedule safety net: whatever the
 * runner (or manual trigger) missed while down is generated on the next call,
 * and days that already have a report are never touched.
 */
export function ensureRecentReports(
  input: EnsureRecentReportsInput
): EnsureRecentReportsResult {
  const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid nowIso: ${String(input.nowIso)}`);
  }
  const timezone = resolveReportTimezone(input.config?.reportTimezone);
  const lookbackDays = Math.min(Math.max(input.lookbackDays ?? 7, 1), 90);
  const repo = new NightlyReportsRepository(input.db);

  const yesterday = mostRecentCompletedReportDate(nowMs, timezone);
  const createdDates: string[] = [];
  const errors: string[] = [];

  for (let offset = lookbackDays - 1; offset >= 0; offset -= 1) {
    const reportDate = addCalendarDays(yesterday, -offset);
    try {
      if (repo.hasReport(reportDate)) {
        continue;
      }
      const { created } = generateNightlyReport({
        db: input.db,
        reportDate,
        timezone,
        nowIso: new Date(nowMs).toISOString(),
        source: input.source ?? "runner",
        config: input.config,
      });
      if (created) {
        createdDates.push(reportDate);
      }
    } catch (error) {
      errors.push(
        `${reportDate}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { timezone, createdDates, errors };
}