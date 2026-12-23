import type Database from "better-sqlite3";

export type NightlyReportGenerationSource = "runner" | "manual" | "startup";

/** A pushed fix, itemized from real push_executions/push_approvals records. */
export interface NightlyPushedFixItem {
  prNumber: number;
  prTitle: string | null;
  workspaceId: string;
  omegaRunId: string | null;
  originalHeadSha: string;
  pushedCommitSha: string | null;
  autonomous: boolean;
  approval: {
    decision: string;
    approvedBy: string | null;
    decidedAt: string;
  } | null;
  pushedAt: string;
}

/** A verification that did not pass, itemized from verification_reports. */
export interface NightlyFailedVerificationItem {
  prNumber: number;
  prTitle: string | null;
  workspaceId: string;
  overallStatus: string;
  dependencyStatus: string;
  testStatus: string;
  lintStatus: string;
  fixValidationStatus: string;
  createdAt: string;
}

/** A human approval decision, with the push outcome that followed (if any). */
export interface NightlyDecisionItem {
  approvalRecordId: number;
  omegaRunId: string;
  prNumber: number;
  prTitle: string | null;
  decision: "approved" | "rejected";
  approvedBy: string | null;
  reason: string | null;
  decidedAt: string;
  headSha: string | null;
  runStatus: string | null;
  verificationOverallStatus: string | null;
  pushOutcome: {
    status: "pushed" | "rejected" | "failed";
    pushedCommitSha: string | null;
    errorMessage: string | null;
    autonomous: boolean;
    createdAt: string;
  } | null;
}

/** A workflow currently paused at the human approval gate (point-in-time). */
export interface NightlyPendingApprovalItem {
  omegaRunId: string;
  prNumber: number | null;
  prTitle: string | null;
  waitingSince: string | null;
  verificationOverallStatus: string | null;
}

export interface NightlyReportSummary {
  version: 1;
  repository: { owner: string; repo: string };
  activity: {
    /** PRs currently tracked in the pull_requests table. */
    prsTracked: number;
    /** Distinct PRs with monitoring events inside the reporting period. */
    prsWithMonitoringActivity: number;
    /** PRs first observed during the period (monitoring_events "new_pr"). */
    newPrsDetected: number;
    /** Distinct PRs whose CI failure was first observed during the period. */
    newFailuresDetected: number;
    /** Distinct PRs with an investigation report created during the period. */
    prsInvestigated: number;
    /** Distinct PRs with a workspace fix verification run during the period. */
    fixesProposed: number;
  };
  repairOutcomes: {
    fixesVerified: number;
    fixesFailedVerification: number;
    fixesInconclusive: number;
    /** Workflow runs that reached the approval gate during the period. */
    approvalsRequested: number;
    /** Runs currently paused at the gate — never counted as pushed. */
    fixesAwaitingApproval: number;
    fixesPushed: number;
    pushesRejected: number;
    pushesFailed: number;
    failedWorkflows: number;
    interruptedWorkflows: number;
  };
  humanIntervention: {
    approvalsRequested: number;
    approvalsGranted: number;
    approvalsRejected: number;
    /** Point-in-time backlog of runs waiting for a human decision. */
    waitingForHumanDecision: number;
    decisions: NightlyDecisionItem[];
    pendingNow: NightlyPendingApprovalItem[];
  };
  reliability: {
    runnerJobsCreated: number;
    runnerJobsSucceeded: number;
    runnerJobsFailed: number;
    runnerJobsExhausted: number;
    /** Sum of retry attempts beyond the first for jobs created in period. */
    runnerJobRetries: number;
    /** Runner availability is live-only (in-memory health server), never persisted. */
    runnerAvailability: null;
    recoveryEvents: {
      workflowInterrupted: number;
      markedStale: number;
      workflowResumed: number;
    };
    monitoringRunFailures: number;
    lastSystemError: { message: string; at: string; source: string } | null;
  };
  highlights: {
    pushedFixes: NightlyPushedFixItem[];
    failedVerifications: NightlyFailedVerificationItem[];
    failedWorkflows: Array<{
      omegaRunId: string;
      prNumber: number | null;
      prTitle: string | null;
      lastErrorCode: string | null;
      lastErrorMessage: string | null;
      settledAt: string;
    }>;
  };
}

export interface NightlyReportRecord {
  id: number;
  reportDate: string;
  timezone: string;
  periodStart: string;
  periodEnd: string;
  generatedAt: string;
  generationSource: NightlyReportGenerationSource;
  summary: NightlyReportSummary;
  createdAt: string;
}

interface NightlyReportRow {
  id: number;
  report_date: string;
  timezone: string;
  period_start: string;
  period_end: string;
  generated_at: string;
  generation_source: NightlyReportGenerationSource;
  summary_json: string;
  created_at: string;
}

function mapRow(row: NightlyReportRow): NightlyReportRecord {
  return {
    id: row.id,
    reportDate: row.report_date,
    timezone: row.timezone,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    generatedAt: row.generated_at,
    generationSource: row.generation_source,
    summary: JSON.parse(row.summary_json) as NightlyReportSummary,
    createdAt: row.created_at,
  };
}

export class NightlyReportsRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * Idempotent insert keyed on report_date. Returns the existing record when
   * a report for the date already exists, so concurrent or repeated callers
   * never create duplicates.
   */
  insertIfMissing(input: {
    reportDate: string;
    timezone: string;
    periodStart: string;
    periodEnd: string;
    generatedAt: string;
    generationSource: NightlyReportGenerationSource;
    summary: NightlyReportSummary;
  }): { inserted: boolean; record: NightlyReportRecord } {
    const result = this.db
      .prepare(
        `INSERT INTO nightly_reports (
           report_date, timezone, period_start, period_end,
           generated_at, generation_source, summary_json, created_at
         ) VALUES (@reportDate, @timezone, @periodStart, @periodEnd,
                    @generatedAt, @generationSource, @summaryJson, @createdAt)
         ON CONFLICT(report_date) DO NOTHING`
      )
      .run({
        reportDate: input.reportDate,
        timezone: input.timezone,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        generatedAt: input.generatedAt,
        generationSource: input.generationSource,
        summaryJson: JSON.stringify(input.summary),
        createdAt: input.generatedAt,
      });

    const existing = this.findByDate(input.reportDate);
    if (!existing) {
      throw new Error(`Failed to read back nightly report for ${input.reportDate}`);
    }
    return { inserted: result.changes > 0, record: existing };
  }

  findByDate(reportDate: string): NightlyReportRecord | null {
    const row = this.db
      .prepare("SELECT * FROM nightly_reports WHERE report_date = ? LIMIT 1")
      .get(reportDate) as NightlyReportRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(id: number): NightlyReportRecord | null {
    const row = this.db
      .prepare("SELECT * FROM nightly_reports WHERE id = ? LIMIT 1")
      .get(id) as NightlyReportRow | undefined;
    return row ? mapRow(row) : null;
  }

  list(input: { limit?: number; offset?: number } = {}): NightlyReportRecord[] {
    const limit = Math.min(Math.max(input.limit ?? 31, 1), 366);
    const offset = Math.max(input.offset ?? 0, 0);
    const rows = this.db
      .prepare("SELECT * FROM nightly_reports ORDER BY report_date DESC, id DESC LIMIT @limit OFFSET @offset")
      .all({ limit, offset }) as NightlyReportRow[];
    return rows.map(mapRow);
  }

  hasReport(reportDate: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM nightly_reports WHERE report_date = ? LIMIT 1")
      .get(reportDate);
    return row !== undefined;
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM nightly_reports").get() as {
      count: number;
    };
    return row.count;
  }
}