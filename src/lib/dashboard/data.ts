import type Database from "better-sqlite3";
import { getDb } from "@/db/client";
import { PullRequestService } from "@/services/pr-service";
import {
  OrchestrationRunsRepository,
  type PersistedOrchestrationRun,
  type PersistedOrchestrationRunEvent,
  type OrchestrationRunStatus,
} from "@/db/repositories/orchestration-runs";
import { VerificationsRepository } from "@/db/repositories/verifications";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import type { PersistedVerificationRecord } from "@/db/repositories/verifications";
import type {
  PersistedPushApproval,
  PersistedPushExecution,
} from "@/db/repositories/push-records";
import type { PersistedPushIntent } from "@/db/repositories/push-intents";
import type { PullRequestListItem, PullRequestDetail } from "@/types/domain";
import { CiChecksRepository } from "@/db/repositories/ci-checks";
import { WorkflowRunsRepository } from "@/db/repositories/workflow-runs";
import { summarizeDetailedCiChecks, type DetailedCiSummary } from "@/lib/ci-status";
import { evaluateSonarQubeQualityGate } from "@/lib/sonarqube-gate";
import {
  deriveCanonicalRunState,
  type CanonicalRunState,
} from "./lifecycle";
import { deriveWorkflowTimeline, type WorkflowStageView } from "./timeline";
import {
  isEligiblePendingApproval,
  resolvePendingApprovalEvidence,
  type EnrichedApprovalItem,
  type ResolveApprovalEvidenceOptions,
} from "./approval-evidence";

/**
 * Read-only data access for the dashboard. Every value shown in the UI comes
 * from these queries against the same SQLite database the backend writes to.
 * No dashboard code ever mutates backend state except the approval decision
 * route, which delegates to the existing resumePrNightwatchWorkflow().
 */

function db(): Database.Database {
  return getDb();
}

// ---------------------------------------------------------------------------
// Overview metrics
// ---------------------------------------------------------------------------

export interface OverviewMetrics {
  openPullRequests: number;
  failingPullRequests: number;
  activeInvestigations: number;
  activeWorkflowRuns: number;
  pendingApprovals: number;
  successfulRepairs: number;
}

export function getOverviewMetrics(): OverviewMetrics {
  const database = db();
  const openPullRequests = (
    database
      .prepare("SELECT COUNT(*) AS c FROM pull_requests WHERE state = 'open'")
      .get() as { c: number }
  ).c;

  const service = new PullRequestService(database);
  const openPrs = service.listPullRequests({ state: "open", limit: 500 });
  const failingPullRequests = openPrs.filter(
    (pr) => pr.ciSummary.overallStatus === "failing"
  ).length;

  const activeInvestigations = (
    database
      .prepare(
        "SELECT COUNT(*) AS c FROM task_status WHERE status IN ('in_progress', 'pending')"
      )
      .get() as { c: number }
  ).c;

  const activeWorkflowRuns = (
    database
      .prepare(
        "SELECT COUNT(*) AS c FROM orchestration_runs WHERE status IN ('queued', 'running')"
      )
      .get() as { c: number }
  ).c;

  const pendingApprovals = countPendingApprovals(database);

  const successfulRepairs = (
    database
      .prepare("SELECT COUNT(*) AS c FROM push_executions WHERE status = 'pushed'")
      .get() as { c: number }
  ).c;

  return {
    openPullRequests,
    failingPullRequests,
    activeInvestigations,
    activeWorkflowRuns,
    pendingApprovals,
    successfulRepairs,
  };
}

// ---------------------------------------------------------------------------
// Pull requests
// ---------------------------------------------------------------------------

export function listPullRequestsForDashboard(filter: {
  state?: string;
  ciStatus?: string;
  limit?: number;
}): PullRequestListItem[] {
  const service = new PullRequestService(db());
  return service.listPullRequests({
    state: filter.state,
    ciStatus: filter.ciStatus as never,
    limit: filter.limit ?? 100,
  });
}

export function getPullRequestDetailForDashboard(
  prNumber: number
): PullRequestDetail | null {
  try {
    return new PullRequestService(db()).getPullRequestDetail(prNumber);
  } catch {
    return null;
  }
}

export function getQualityGateForPr(prNumber: number, headSha: string) {
  try {
    return new PullRequestService(db()).evaluateQualityGate(prNumber, headSha);
  } catch {
    return null;
  }
}

export function getLatestInvestigation(prNumber: number) {
  try {
    return new InvestigationsRepository(db()).findLatestByPrNumber(prNumber);
  } catch {
    return null;
  }
}

export function getLatestVerificationForPr(
  prNumber: number
): PersistedVerificationRecord | null {
  const row = db()
    .prepare(
      `SELECT * FROM verification_reports WHERE pr_number = ? ORDER BY id DESC LIMIT 1`
    )
    .get(prNumber) as { workspace_id: string } | undefined;
  if (!row) return null;
  const repo = new VerificationsRepository(db());
  return repo.findLatestByPrAndWorkspace(prNumber, row.workspace_id);
}

export function getVerificationsForPr(
  prNumber: number
): PersistedVerificationRecord[] {
  const rows = db()
    .prepare(
      `SELECT DISTINCT workspace_id FROM verification_reports WHERE pr_number = ? ORDER BY workspace_id`
    )
    .all(prNumber) as Array<{ workspace_id: string }>;
  const repo = new VerificationsRepository(db());
  const records: PersistedVerificationRecord[] = [];
  for (const row of rows) {
    const record = repo.findLatestByPrAndWorkspace(prNumber, row.workspace_id);
    if (record) records.push(record);
  }
  return records;
}

export function getPushApprovalsForPr(prNumber: number): PersistedPushApproval[] {
  const rows = db()
    .prepare(
      `SELECT * FROM push_approvals WHERE pr_number = ? ORDER BY id DESC LIMIT 20`
    )
    .all(prNumber) as Array<Record<string, unknown>>;
  return rows.map(mapPushApprovalRow);
}

export function getPushExecutionsForPr(prNumber: number) {
  const rows = db()
    .prepare(
      `SELECT * FROM push_executions WHERE pr_number = ? ORDER BY id DESC LIMIT 20`
    )
    .all(prNumber) as Array<Record<string, unknown>>;
  return rows.map(mapPushExecutionRow);
}

// ---------------------------------------------------------------------------
// Orchestration runs
// ---------------------------------------------------------------------------

export interface OrchestrationRunListItem extends PersistedOrchestrationRun {
  prTitle: string | null;
  prState: string | null;
  canonical: CanonicalRunState;
}

function loadPrContextForRuns(
  runs: readonly PersistedOrchestrationRun[],
  database: Database.Database
) {
  const prNumbers = [...new Set(runs.map((r) => r.prNumber).filter((n): n is number => n !== null))];
  const prInfoByNumber = new Map<number, { headSha: string; state: string; title: string }>();
  const ciChecksByPr = new Map<number, ReturnType<CiChecksRepository["findByPrNumber"]>>();
  const ciSummaryByPr = new Map<number, DetailedCiSummary>();
  const verificationByPr = new Map<number, PersistedVerificationRecord>();
  const qualityGateByPr = new Map<number, ReturnType<typeof evaluateSonarQubeQualityGate>>();

  if (prNumbers.length === 0) {
    return { prInfoByNumber, ciChecksByPr, ciSummaryByPr, verificationByPr, qualityGateByPr };
  }

  const placeholders = prNumbers.map(() => "?").join(",");
  const prRows = database
    .prepare(`SELECT pr_number, head_sha, state, title FROM pull_requests WHERE pr_number IN (${placeholders})`)
    .all(...prNumbers) as Array<{ pr_number: number; head_sha: string; state: string; title: string }>;
  for (const row of prRows) {
    prInfoByNumber.set(row.pr_number, {
      headSha: row.head_sha,
      state: row.state,
      title: row.title,
    });
  }

  const allChecks = new CiChecksRepository(database).findAllForPrNumbers(prNumbers);
  const allChecksByPr = new Map<number, typeof allChecks>();
  for (const check of allChecks) {
    const list = allChecksByPr.get(check.prNumber) ?? [];
    list.push(check);
    allChecksByPr.set(check.prNumber, list);
  }

  const verificationsRepo = new VerificationsRepository(database);
  for (const prNumber of prNumbers) {
    const info = prInfoByNumber.get(prNumber);
    const prChecks = allChecksByPr.get(prNumber) ?? [];
    const headChecks = info ? prChecks.filter((c) => c.headSha === info.headSha) : prChecks;
    ciChecksByPr.set(prNumber, headChecks);
    ciSummaryByPr.set(prNumber, summarizeDetailedCiChecks(headChecks));

    if (info) {
      qualityGateByPr.set(
        prNumber,
        evaluateSonarQubeQualityGate({
          prNumber,
          currentHeadSha: info.headSha,
          checks: prChecks,
        })
      );
    }

    const latestVRow = database
      .prepare(`SELECT workspace_id FROM verification_reports WHERE pr_number = ? ORDER BY id DESC LIMIT 1`)
      .get(prNumber) as { workspace_id: string } | undefined;
    if (latestVRow) {
      const v = verificationsRepo.findLatestByPrAndWorkspace(prNumber, latestVRow.workspace_id);
      if (v) verificationByPr.set(prNumber, v);
    }
  }

  return { prInfoByNumber, ciChecksByPr, ciSummaryByPr, verificationByPr, qualityGateByPr };
}

function deriveCanonicalStatesForRuns(
  runs: readonly PersistedOrchestrationRun[],
  database: Database.Database = db()
): Map<string, CanonicalRunState> {
  const result = new Map<string, CanonicalRunState>();
  if (runs.length === 0) return result;
  const runIds = [...new Set(runs.map((r) => r.omegaRunId))];
  const placeholders = runIds.map(() => "?").join(",");

  const approvalRows = database
    .prepare(
      `SELECT * FROM push_approvals WHERE omega_run_id IN (${placeholders}) ORDER BY id DESC`
    )
    .all(...runIds) as Array<Record<string, unknown>>;
  const approvalsByRun = new Map<string, PersistedPushApproval[]>();
  for (const row of approvalRows) {
    const mapped = mapPushApprovalRow(row);
    const list = approvalsByRun.get(mapped.omegaRunId) ?? [];
    list.push(mapped);
    approvalsByRun.set(mapped.omegaRunId, list);
  }

  const execRows = database
    .prepare(
      `SELECT * FROM push_executions WHERE omega_run_id IN (${placeholders}) ORDER BY id DESC`
    )
    .all(...runIds) as Array<Record<string, unknown>>;
  const execsByRun = new Map<string, PersistedPushExecution[]>();
  for (const row of execRows) {
    const mapped = mapPushExecutionRow(row);
    if (!mapped.omegaRunId) continue;
    const list = execsByRun.get(mapped.omegaRunId) ?? [];
    list.push(mapped);
    execsByRun.set(mapped.omegaRunId, list);
  }

  const intentRows = database
    .prepare(
      `SELECT * FROM push_intents WHERE omega_run_id IN (${placeholders}) ORDER BY id DESC`
    )
    .all(...runIds) as Array<Record<string, unknown>>;
  const intentsByRun = new Map<string, PersistedPushIntent[]>();
  for (const row of intentRows) {
    const omegaRunId = (row.omega_run_id as string | null) ?? null;
    if (!omegaRunId) continue;
    const mapped: PersistedPushIntent = {
      id: Number(row.id),
      intentKey: String(row.intent_key),
      omegaRunId,
      approvalId: (row.approval_id as string | null) ?? null,
      approvalRecordId: (row.approval_record_id as number | null) ?? null,
      prNumber: Number(row.pr_number),
      workspaceId: String(row.workspace_id),
      headBranch: String(row.head_branch),
      baseBranch: String(row.base_branch),
      originalHeadSha: String(row.original_head_sha),
      localCommitSha: (row.local_commit_sha as string | null) ?? null,
      observedRemoteHeadSha: (row.observed_remote_head_sha as string | null) ?? null,
      status: String(row.status) as PersistedPushIntent["status"],
      commitMessage: (row.commit_message as string | null) ?? null,
      modifiedFiles: JSON.parse(String(row.modified_files_json ?? "[]")) as string[],
      autonomous: Number(row.autonomous) === 1,
      errorMessage: (row.error_message as string | null) ?? null,
      createdAt: String(row.created_at),
      resolvedAt: (row.resolved_at as string | null) ?? null,
    };
    const list = intentsByRun.get(omegaRunId) ?? [];
    list.push(mapped);
    intentsByRun.set(omegaRunId, list);
  }

  const { prInfoByNumber, ciChecksByPr, ciSummaryByPr, verificationByPr, qualityGateByPr } =
    loadPrContextForRuns(runs, database);

  for (const run of runs) {
    const prInfo = run.prNumber !== null ? prInfoByNumber.get(run.prNumber) : undefined;
    const ciChecks = run.prNumber !== null ? ciChecksByPr.get(run.prNumber) : undefined;
    const ciSummary = run.prNumber !== null ? ciSummaryByPr.get(run.prNumber) : undefined;
    const verification = run.prNumber !== null ? verificationByPr.get(run.prNumber) : undefined;
    const qualityGate = run.prNumber !== null ? qualityGateByPr.get(run.prNumber) : undefined;

    result.set(
      run.omegaRunId,
      deriveCanonicalRunState({
        run,
        approvals: approvalsByRun.get(run.omegaRunId) ?? [],
        executions: execsByRun.get(run.omegaRunId) ?? [],
        intents: intentsByRun.get(run.omegaRunId) ?? [],
        prState: prInfo?.state ?? null,
        ciChecks,
        ciSummary,
        verificationStatus: verification?.overallStatus ?? null,
        qualityGateStatus: qualityGate?.status ?? null,
      })
    );
  }
  return result;
}

export function countPendingApprovals(database: Database.Database = db()): number {
  const rows = database
    .prepare(
      `SELECT * FROM orchestration_runs WHERE status = 'waiting_approval' ORDER BY updated_at DESC`
    )
    .all() as Array<Record<string, unknown>>;
  if (rows.length === 0) return 0;
  const runs = rows.map(mapOrchestrationRunRow);
  const states = deriveCanonicalStatesForRuns(runs, database);
  let count = 0;
  for (const run of runs) {
    if (states.get(run.omegaRunId)?.isWaitingForApproval) count += 1;
  }
  return count;
}

export function getLatestCanonicalRunForPrs(
  prNumbers: readonly number[],
  database: Database.Database = db()
): Map<number, { run: PersistedOrchestrationRun; canonical: CanonicalRunState }> {
  const map = new Map<number, { run: PersistedOrchestrationRun; canonical: CanonicalRunState }>();
  if (prNumbers.length === 0) return map;
  const placeholders = prNumbers.map(() => "?").join(",");
  const rows = database
    .prepare(
      `SELECT * FROM orchestration_runs
       WHERE pr_number IN (${placeholders})
       ORDER BY updated_at DESC, id DESC`
    )
    .all(...prNumbers) as Array<Record<string, unknown>>;
  const latestRuns: PersistedOrchestrationRun[] = [];
  const seenPr = new Set<number>();
  for (const row of rows) {
    const mapped = mapOrchestrationRunRow(row);
    if (mapped.prNumber === null || seenPr.has(mapped.prNumber)) continue;
    seenPr.add(mapped.prNumber);
    latestRuns.push(mapped);
  }
  const states = deriveCanonicalStatesForRuns(latestRuns, database);
  for (const run of latestRuns) {
    if (run.prNumber === null) continue;
    const canonical = states.get(run.omegaRunId);
    if (canonical) {
      map.set(run.prNumber, { run, canonical });
    }
  }
  return map;
}

export function listOrchestrationRuns(
  filter: {
    status?: OrchestrationRunStatus;
    prNumber?: number;
    limit?: number;
  },
  database: Database.Database = db()
): OrchestrationRunListItem[] {
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};
  if (filter.status) {
    clauses.push("r.status = @status");
    params.status = filter.status;
  }
  if (filter.prNumber !== undefined) {
    clauses.push("r.pr_number = @prNumber");
    params.prNumber = filter.prNumber;
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(filter.limit ?? 50, 200);
  const rows = database
    .prepare(
      `SELECT r.*, p.title AS pr_title, p.state AS pr_state
       FROM orchestration_runs r
       LEFT JOIN pull_requests p ON p.pr_number = r.pr_number
       ${where}
       ORDER BY r.updated_at DESC
       LIMIT @limit`
    )
    .all({ ...params, limit }) as Array<Record<string, unknown>>;
  const runs = rows.map(mapOrchestrationRunRow);
  const canonicalByRun = deriveCanonicalStatesForRuns(runs, database);
  return rows.map((row, i) => {
    const run = runs[i];
    return {
      ...run,
      prTitle: (row.pr_title as string | null) ?? null,
      prState: (row.pr_state as string | null) ?? null,
      canonical: canonicalByRun.get(run.omegaRunId)!,
    };
  });
}

export interface OrchestrationRunDetail {
  run: PersistedOrchestrationRun;
  canonical: CanonicalRunState;
  prTitle: string | null;
  prState: string | null;
  prNumber: number | null;
  ciSummary: DetailedCiSummary | null;
  events: PersistedOrchestrationRunEvent[];
  timeline: WorkflowStageView[];
}

export function getOrchestrationRunDetail(
  omegaRunId: string
): OrchestrationRunDetail | null {
  const database = db();
  const repo = new OrchestrationRunsRepository(database);
  const run = repo.findByOmegaRunId(omegaRunId);
  if (!run) return null;
  const events = repo.listEvents(omegaRunId);
  const canonical = deriveCanonicalStatesForRuns([run], database).get(run.omegaRunId)!;
  const prRow = run.prNumber
    ? (database
        .prepare("SELECT title, state, head_sha FROM pull_requests WHERE pr_number = ?")
        .get(run.prNumber) as { title: string; state: string; head_sha: string } | undefined)
    : undefined;

  let ciSummary: DetailedCiSummary | null = null;
  let timelineContext: Parameters<typeof deriveWorkflowTimeline>[3] | undefined;

  if (run.prNumber !== null) {
    const allChecks = new CiChecksRepository(database).findByPrNumber(run.prNumber);
    const headChecks = prRow ? allChecks.filter((c) => c.headSha === prRow.head_sha) : allChecks;
    ciSummary = summarizeDetailedCiChecks(headChecks);
    const workflowRuns = new WorkflowRunsRepository(database).findByPrNumber(
      run.prNumber,
      prRow?.head_sha
    );
    const verification = getLatestVerificationForPr(run.prNumber);
    const qualityGate = prRow
      ? evaluateSonarQubeQualityGate({
          prNumber: run.prNumber,
          currentHeadSha: prRow.head_sha,
          checks: allChecks,
        })
      : null;

    timelineContext = {
      prNumber: run.prNumber,
      prState: prRow?.state ?? null,
      ciChecks: headChecks,
      ciSummary,
      workflowRuns,
      verification,
      qualityGate,
    };
  }

  return {
    run,
    canonical,
    prTitle: prRow?.title ?? null,
    prState: prRow?.state ?? null,
    prNumber: run.prNumber,
    ciSummary,
    events,
    timeline: deriveWorkflowTimeline(run, events, canonical, timelineContext),
  };
}

export function listOrchestrationRunsForPr(prNumber: number): OrchestrationRunListItem[] {
  return listOrchestrationRuns({ prNumber, limit: 20 });
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

export interface PendingApproval {
  run: PersistedOrchestrationRun;
  canonical: CanonicalRunState;
  prNumber: number | null;
  prTitle: string | null;
  prUrl: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  headSha: string | null;
  repository: string | null;
  latestVerification: {
    overallStatus: string;
    workspaceId: string;
    modifiedFiles: string[];
    timestamp: string;
  } | null;
  qualityGate: {
    status: string;
    passed: boolean;
    reason: string;
  } | null;
  approvalId: string | null;
  waitingSince: string | null;
}

export function getPendingApprovals(
  database: Database.Database = db()
): PendingApproval[] {
  const runs = listOrchestrationRuns(
    { status: "waiting_approval", limit: 50 },
    database
  ).filter((run) => run.canonical.isWaitingForApproval);
  const prService = new PullRequestService(database);
  return runs.map((run) => {
    const pr =
      run.prNumber !== null
        ? safePrDetail(prService, run.prNumber)
        : null;
    const latestVerification =
      run.prNumber !== null ? getLatestVerificationForPr(run.prNumber) : null;
    const qualityGate =
      pr !== null ? getQualityGateForPr(pr.prNumber, pr.headSha) : null;
    return {
      run,
      canonical: run.canonical,
      prNumber: run.prNumber,
      prTitle: pr?.title ?? null,
      prUrl: pr?.url ?? null,
      headBranch: pr?.headBranch ?? null,
      baseBranch: pr?.baseBranch ?? null,
      headSha: pr?.headSha ?? null,
      repository: pr ? `${pr.owner}/${pr.repo}` : null,
      latestVerification: latestVerification
        ? {
            overallStatus: latestVerification.overallStatus,
            workspaceId: latestVerification.workspaceId,
            modifiedFiles: latestVerification.report.modifiedFiles,
            timestamp: latestVerification.createdAt,
          }
        : null,
      qualityGate: qualityGate
        ? {
            status: qualityGate.status,
            passed: qualityGate.passed,
            reason: qualityGate.reason,
          }
        : null,
      approvalId: run.approvalId,
      waitingSince: run.lastTransitionAt,
    };
  });
}

export async function getPendingApprovalsWithEvidence(
  options?: Partial<ResolveApprovalEvidenceOptions>
): Promise<EnrichedApprovalItem[]> {
  const database = options?.db ?? db();
  const pending = getPendingApprovals(database);
  const resolved = await Promise.all(
    pending.map((item) =>
      resolvePendingApprovalEvidence(item, {
        db: database,
        store: options?.store,
        workspacesDir: options?.workspacesDir,
      })
    )
  );
  return resolved.filter(isEligiblePendingApproval);
}

export interface RecentApprovalDecision {
  approval: PersistedPushApproval;
  runStatus: OrchestrationRunStatus | null;
}

const APPROVAL_DECISION_ORDER_BY = `
  CASE WHEN julianday(a.decided_at) IS NULL THEN 1 ELSE 0 END ASC,
  julianday(a.decided_at) DESC,
  a.decided_at DESC,
  a.id DESC`;

export function getRecentApprovalDecisions(
  limit = 10,
  database: Database.Database = db()
): RecentApprovalDecision[] {
  const rows = database
    .prepare(
      `SELECT a.*, r.status AS run_status
       FROM push_approvals a
       LEFT JOIN orchestration_runs r ON r.omega_run_id = a.omega_run_id
       ORDER BY ${APPROVAL_DECISION_ORDER_BY}
       LIMIT @limit`
    )
    .all({ limit }) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    approval: mapPushApprovalRow(row),
    runStatus: (row.run_status as OrchestrationRunStatus | null) ?? null,
  }));
}

export interface ApprovalDecisionHistoryItem {
  approval: PersistedPushApproval;
  runStatus: OrchestrationRunStatus | null;
  prTitle: string | null;
  prUrl: string | null;
  /** Latest verification recorded for the PR at decision time. */
  verification: { overallStatus: string; workspaceId: string; createdAt: string } | null;
  /** SonarQube gate evaluated against the approval's head SHA, when known. */
  qualityGate: {
    status: string;
    passed: boolean;
    conclusion: string | null;
  } | null;
  /** Most recent push execution tied to this approval record, if any. */
  pushOutcome: {
    status: "pushed" | "rejected" | "failed";
    pushedCommitSha: string | null;
    errorMessage: string | null;
    autonomous: boolean;
    createdAt: string;
  } | null;
}

/**
 * Decided approvals (approved/rejected) with the evidence and push outcome
 * that followed each decision. Read-only; never mutates approval state.
 */
export function getApprovalDecisionHistory(
  limit = 25,
  database: Database.Database = db()
): ApprovalDecisionHistoryItem[] {
  const rows = database
    .prepare(
      `SELECT a.*, r.status AS run_status,
              p.title AS pr_title, p.url AS pr_url,
              (SELECT v.overall_status FROM verification_reports v
                WHERE v.pr_number = a.pr_number ORDER BY v.id DESC LIMIT 1)
                AS verification_status,
              (SELECT v.workspace_id FROM verification_reports v
                WHERE v.pr_number = a.pr_number ORDER BY v.id DESC LIMIT 1)
                AS verification_workspace_id,
              (SELECT v.created_at FROM verification_reports v
                WHERE v.pr_number = a.pr_number ORDER BY v.id DESC LIMIT 1)
                AS verification_created_at,
              e.status AS push_status, e.pushed_commit_sha, e.error_message AS push_error,
              e.autonomous AS push_autonomous, e.created_at AS push_created_at
       FROM push_approvals a
       LEFT JOIN orchestration_runs r ON r.omega_run_id = a.omega_run_id
       LEFT JOIN pull_requests p ON p.pr_number = a.pr_number
       LEFT JOIN push_executions e ON e.id = (
         SELECT MAX(e2.id) FROM push_executions e2 WHERE e2.approval_record_id = a.id
       )
       ORDER BY ${APPROVAL_DECISION_ORDER_BY}
       LIMIT @limit`
    )
    .all({ limit }) as Array<Record<string, unknown>>;

  return rows.map((row) => {
    const approval = mapPushApprovalRow(row);
    const qualityGate = approval.headSha
      ? getQualityGateForPr(approval.prNumber, approval.headSha)
      : null;
    return {
      approval,
      runStatus: (row.run_status as OrchestrationRunStatus | null) ?? null,
      prTitle: (row.pr_title as string | null) ?? null,
      prUrl: (row.pr_url as string | null) ?? null,
      verification: row.verification_status
        ? {
            overallStatus: String(row.verification_status),
            workspaceId: String(row.verification_workspace_id),
            createdAt: String(row.verification_created_at),
          }
        : null,
      qualityGate: qualityGate
        ? {
            status: qualityGate.status,
            passed: qualityGate.passed,
            conclusion: qualityGate.conclusion,
          }
        : null,
      pushOutcome: row.push_status
        ? {
            status: row.push_status as "pushed" | "rejected" | "failed",
            pushedCommitSha: (row.pushed_commit_sha as string | null) ?? null,
            errorMessage: (row.push_error as string | null) ?? null,
            autonomous: Number(row.push_autonomous) === 1,
            createdAt: String(row.push_created_at),
          }
        : null,
    };
  });
}

function safePrDetail(service: PullRequestService, prNumber: number) {
  try {
    return service.getPullRequestDetail(prNumber);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Activity feed
// ---------------------------------------------------------------------------

export interface ActivityEvent {
  id: string;
  timestamp: string;
  source: "orchestration" | "monitoring" | "push";
  eventType: string;
  prNumber: number | null;
  runId: string | null;
  status: string | null;
  description: string | null;
}

export function getActivityFeed(limit = 20): ActivityEvent[] {
  const capped = Math.min(limit, 200);
  const database = db();
  const events: ActivityEvent[] = [];

  const orchestrationEvents = database
    .prepare(
      `SELECT e.id, e.event_type, e.message, e.to_status, e.created_at,
              r.omega_run_id, r.pr_number
       FROM orchestration_run_events e
       LEFT JOIN orchestration_runs r ON r.omega_run_id = e.omega_run_id
       ORDER BY e.id DESC
       LIMIT @limit`
    )
    .all({ limit: capped }) as Array<Record<string, unknown>>;
  for (const row of orchestrationEvents) {
    events.push({
      id: `orch-${row.id}`,
      timestamp: String(row.created_at),
      source: "orchestration",
      eventType: String(row.event_type),
      prNumber: (row.pr_number as number | null) ?? null,
      runId: (row.omega_run_id as string | null) ?? null,
      status: (row.to_status as string | null) ?? null,
      description: (row.message as string | null) ?? null,
    });
  }

  const monitoringEvents = database
    .prepare(
      `SELECT id, event_type, overall_status, pr_number, updated_at, created_at
       FROM monitoring_events
       ORDER BY updated_at DESC
       LIMIT @limit`
    )
    .all({ limit: capped }) as Array<Record<string, unknown>>;
  for (const row of monitoringEvents) {
    events.push({
      id: `mon-${row.id}`,
      timestamp: String(row.updated_at ?? row.created_at),
      source: "monitoring",
      eventType: String(row.event_type),
      prNumber: (row.pr_number as number | null) ?? null,
      runId: null,
      status: (row.overall_status as string | null) ?? null,
      description: `PR status observed: ${String(row.overall_status)}`,
    });
  }

  const monitoringRuns = database
    .prepare(
      `SELECT id, agent, status, total_prs, failing, error_message, started_at, completed_at
       FROM monitoring_runs
       ORDER BY id DESC
       LIMIT @limit`
    )
    .all({ limit: capped }) as Array<Record<string, unknown>>;
  for (const row of monitoringRuns) {
    events.push({
      id: `monrun-${row.id}`,
      timestamp: String(row.started_at),
      source: "monitoring",
      eventType: `monitoring_${row.status}`,
      prNumber: null,
      runId: null,
      status: String(row.status),
      description:
        row.status === "completed"
          ? `Monitoring run completed: ${row.total_prs} PRs (${row.failing} failing)`
          : row.status === "failed"
            ? `Monitoring run failed: ${String(row.error_message ?? "unknown")}`
            : "Monitoring run started",
    });
  }

  const pushExecutions = database
    .prepare(
      `SELECT id, pr_number, status, omega_run_id, pushed_commit_sha, error_message, created_at
       FROM push_executions
       ORDER BY id DESC
       LIMIT @limit`
    )
    .all({ limit: capped }) as Array<Record<string, unknown>>;
  for (const row of pushExecutions) {
    events.push({
      id: `push-${row.id}`,
      timestamp: String(row.created_at),
      source: "push",
      eventType:
        row.status === "pushed" ? "push_completed" : `push_${String(row.status)}`,
      prNumber: (row.pr_number as number | null) ?? null,
      runId: (row.omega_run_id as string | null) ?? null,
      status: String(row.status),
      description:
        row.status === "pushed"
          ? `Push completed: ${String(row.pushed_commit_sha ?? "")}`.trim()
          : `Push ${String(row.status)}: ${String(row.error_message ?? "")}`.trim(),
    });
  }

  events.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
  return events.slice(0, capped);
}

export interface ActivityLogFilter {
  eventType?: string;
  prNumber?: number;
  status?: string;
  from?: string;
  to?: string;
  search?: string;
  limit?: number;
}

export function queryActivityLogs(filter: ActivityLogFilter): ActivityEvent[] {
  let events = getActivityFeed(200);
  if (filter.eventType) {
    events = events.filter((event) => event.eventType === filter.eventType);
  }
  if (filter.prNumber !== undefined) {
    events = events.filter((event) => event.prNumber === filter.prNumber);
  }
  if (filter.status) {
    events = events.filter((event) => event.status === filter.status);
  }
  if (filter.from) {
    const from = Date.parse(filter.from);
    if (!Number.isNaN(from)) {
      events = events.filter((event) => Date.parse(event.timestamp) >= from);
    }
  }
  if (filter.to) {
    const to = Date.parse(filter.to);
    if (!Number.isNaN(to)) {
      events = events.filter((event) => Date.parse(event.timestamp) <= to + 86_399_999);
    }
  }
  if (filter.search) {
    const needle = filter.search.toLowerCase();
    events = events.filter((event) =>
      [event.eventType, event.description ?? "", event.runId ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(needle)
    );
  }
  return events.slice(0, Math.min(filter.limit ?? 100, 200));
}

export function getDistinctEventTypes(): string[] {
  const events = getActivityFeed(200);
  return [...new Set(events.map((event) => event.eventType))].sort();
}

// ---------------------------------------------------------------------------
// Runner jobs / reliability
// ---------------------------------------------------------------------------

export interface RunnerJobStats {
  total: number;
  byStatus: Record<string, number>;
  retries: number;
  lastError: string | null;
  recentJobs: Array<{
    id: number;
    prNumber: number;
    status: string;
    outcome: string | null;
    attempts: number;
    maxAttempts: number;
    lastError: string | null;
    createdAt: string;
    completedAt: string | null;
  }>;
  recoveryEvents: ActivityEvent[];
}

export function getRunnerJobStats(): RunnerJobStats {
  const database = db();
  const statusRows = database
    .prepare("SELECT status, COUNT(*) AS c FROM runner_jobs GROUP BY status")
    .all() as Array<{ status: string; c: number }>;
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const row of statusRows) {
    byStatus[row.status] = row.c;
    total += row.c;
  }
  const retries = (
    database
      .prepare("SELECT COALESCE(SUM(attempts - 1), 0) AS c FROM runner_jobs")
      .get() as { c: number }
  ).c;
  const lastErrorRow = database
    .prepare(
      "SELECT last_error FROM runner_jobs WHERE last_error IS NOT NULL ORDER BY id DESC LIMIT 1"
    )
    .get() as { last_error: string | null } | undefined;
  const recentJobs = database
    .prepare(
      `SELECT id, pr_number, status, outcome, attempts, max_attempts, last_error, created_at, completed_at
       FROM runner_jobs ORDER BY id DESC LIMIT 10`
    )
    .all() as Array<Record<string, unknown>>;

  const recoveryEvents = getActivityFeed(200).filter((event) =>
    ["workflow_interrupted", "marked_stale", "workflow_resumed"].includes(event.eventType)
  );

  return {
    total,
    byStatus,
    retries,
    lastError: lastErrorRow?.last_error ?? null,
    recentJobs: recentJobs.map((row) => ({
      id: Number(row.id),
      prNumber: Number(row.pr_number),
      status: String(row.status),
      outcome: (row.outcome as string | null) ?? null,
      attempts: Number(row.attempts),
      maxAttempts: Number(row.max_attempts),
      lastError: (row.last_error as string | null) ?? null,
      createdAt: String(row.created_at),
      completedAt: (row.completed_at as string | null) ?? null,
    })),
    recoveryEvents,
  };
}

// ---------------------------------------------------------------------------
// Row mappers (mirror repository row shapes without mutating backend code)
// ---------------------------------------------------------------------------

function mapOrchestrationRunRow(row: Record<string, unknown>): PersistedOrchestrationRun {
  return {
    id: Number(row.id),
    omegaRunId: String(row.omega_run_id),
    workflowId: (row.workflow_id as string | null) ?? null,
    prNumber: (row.pr_number as number | null) ?? null,
    findingIndex: (row.finding_index as number | null) ?? null,
    status: String(row.status) as OrchestrationRunStatus,
    omegaStatus: (row.omega_status as string | null) ?? null,
    currentStage: (row.current_stage as string | null) ?? null,
    approvalId: (row.approval_id as string | null) ?? null,
    approvalDecision:
      (row.approval_decision as "approved" | "rejected" | null) ?? null,
    runStorePath: (row.run_store_path as string | null) ?? null,
    lastErrorCode: (row.last_error_code as string | null) ?? null,
    lastErrorMessage: (row.last_error_message as string | null) ?? null,
    startedAt: (row.started_at as string | null) ?? null,
    completedAt: (row.completed_at as string | null) ?? null,
    lastTransitionAt: String(row.last_transition_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    instanceId: (row.instance_id as string | null) ?? null,
    ownerPid: (row.owner_pid as number | null) ?? null,
    ownerStartedAt: (row.owner_started_at as string | null) ?? null,
    heartbeatAt: (row.heartbeat_at as string | null) ?? null,
    leaseExpiresAt: (row.lease_expires_at as string | null) ?? null,
    attempt: Number(row.attempt),
    idempotencyKey: (row.idempotency_key as string | null) ?? null,
    resultOmegaRunId: (row.result_omega_run_id as string | null) ?? null,
    resumedFromRunId: (row.resumed_from_run_id as string | null) ?? null,
    reconciliationCount: Number(row.reconciliation_count),
  };
}

function mapPushApprovalRow(row: Record<string, unknown>): PersistedPushApproval {
  return {
    id: Number(row.id),
    omegaRunId: String(row.omega_run_id),
    approvalId: String(row.approval_id),
    prNumber: Number(row.pr_number),
    workspaceId: (row.workspace_id as string | null) ?? null,
    headBranch: (row.head_branch as string | null) ?? null,
    baseBranch: (row.base_branch as string | null) ?? null,
    headSha: (row.head_sha as string | null) ?? null,
    decision: String(row.decision) as "approved" | "rejected",
    approvedBy: (row.approved_by as string | null) ?? null,
    reason: (row.reason as string | null) ?? null,
    decidedAt: row.decided_at == null ? "" : String(row.decided_at),
  };
}

function mapPushExecutionRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    prNumber: Number(row.pr_number),
    workspaceId: String(row.workspace_id),
    omegaRunId: (row.omega_run_id as string | null) ?? null,
    approvalRecordId: (row.approval_record_id as number | null) ?? null,
    headBranch: String(row.head_branch),
    baseBranch: String(row.base_branch),
    originalHeadSha: String(row.original_head_sha),
    pushedCommitSha: (row.pushed_commit_sha as string | null) ?? null,
    status: String(row.status) as "pushed" | "rejected" | "failed",
    autonomous: row.autonomous === 1,
    commitMessage: (row.commit_message as string | null) ?? null,
    modifiedFiles: JSON.parse(String(row.modified_files_json ?? "[]")) as string[],
    errorMessage: (row.error_message as string | null) ?? null,
    intentKey: (row.intent_key as string | null) ?? null,
    createdAt: String(row.created_at),
  };
}