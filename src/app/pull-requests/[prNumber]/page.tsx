'use client';

import Link from 'next/link';
import { useEffect, useState, useCallback } from 'react';
import type { PersistedOrchestrationRun } from '@/db/repositories/orchestration-runs';
import type {
  PersistedPushApproval,
  PersistedPushExecution,
} from '@/db/repositories/push-records';
import {
  buildPrStatusCardViewModel,
  type PrStatusCardViewModel,
} from '@/lib/dashboard/pr-detail-view';
import type {
  ResolvedSonarQubeEvidence,
  ResolvedVerificationEvidence,
} from '@/lib/pr-evidence';
import type { QualityGateEvaluation } from '@/types/domain';

interface CheckResult {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  detailsUrl: string | null;
  headSha: string;
}

interface CIState {
  overallStatus: string;
  total: number;
  passing: number;
  failing: number;
  running: number;
  pending: number;
  checks: CheckResult[];
  lastRefreshedAt: string | null;
  allTerminal: boolean;
}

interface PageData {
  prNumber: number;
  title: string;
  owner: string;
  repo: string;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  prStatus: string;
  url: string;
  ciState: CIState;
  statusCard: PrStatusCardViewModel;
  latestVerification: ResolvedVerificationEvidence | null;
  qualityGate: ResolvedSonarQubeEvidence | null;
  currentHeadQualityGate: QualityGateEvaluation | null;
  orchestrationRuns: PersistedOrchestrationRun[];
  pushApprovals: PersistedPushApproval[];
  pushExecutions: PersistedPushExecution[];
}

function normalizeCheckState(status: string, conclusion: string | null): string {
  if (status === 'queued') return 'QUEUED';
  if (status === 'in_progress') return 'IN PROGRESS';
  if (status === 'completed') {
    if (conclusion === 'success') return 'SUCCESS';
    if (conclusion === 'failure') return 'FAILURE';
    if (conclusion === 'cancelled') return 'CANCELLED';
    if (conclusion === 'skipped') return 'SKIPPED';
    if (conclusion === 'timed_out') return 'CANCELLED';
    return 'UNKNOWN';
  }
  return 'UNKNOWN';
}

function isTerminalState(state: string): boolean {
  return ['SUCCESS', 'FAILURE', 'CANCELLED', 'SKIPPED', 'UNKNOWN'].includes(state);
}

function shortSha(sha: string | null | undefined): string {
  if (!sha) return '—';
  if (sha.length <= 11) return sha;
  return `${sha.slice(0, 7)}…${sha.slice(-4)}`;
}

async function fetchPageData(prNumber: number): Promise<PageData> {
  const [prResp, checksResp] = await Promise.all([
    fetch(`/api/prs/${prNumber}`),
    fetch(`/api/prs/${prNumber}/checks`),
  ]);

  if (!prResp.ok) {
    throw new Error(`Failed to load PR #${prNumber}`);
  }

  const prData = await prResp.json();
  const checksData = checksResp.ok ? await checksResp.json() : {};

  const pr = prData.pullRequest || prData;
  const rawChecks: any[] = checksData.ciChecks || pr.ciChecks || [];
  const checks: CheckResult[] = rawChecks.map((c: any) => ({
    id: c.githubCheckId || c.id,
    name: c.name,
    status: normalizeCheckState(c.status, c.conclusion),
    conclusion: c.conclusion || null,
    startedAt: c.startedAt,
    completedAt: c.completedAt,
    detailsUrl: c.detailsUrl,
    headSha: c.headSha,
  }));

  const ciSummary = checksData.ciSummary || pr.ciSummary || {};
  const terminalChecks = checks.filter((c) => isTerminalState(c.status));
  const allTerminal = terminalChecks.length === checks.length && checks.length > 0;

  let overallStatus: string;
  if (checks.length === 0) {
    overallStatus = 'UNKNOWN';
  } else if (!allTerminal) {
    overallStatus = 'IN PROGRESS';
  } else if (checks.some((c) => c.status === 'FAILURE' || c.status === 'CANCELLED')) {
    overallStatus = 'FAILURE';
  } else {
    overallStatus = 'SUCCESS';
  }

  const ciState: CIState = {
    overallStatus,
    total: ciSummary.total ?? checks.length,
    passing: ciSummary.passing ?? checks.filter((c) => c.status === 'SUCCESS').length,
    failing: ciSummary.failing ?? checks.filter((c) => c.status === 'FAILURE').length,
    running: ciSummary.pending ?? checks.filter((c) => c.status === 'IN PROGRESS' || c.status === 'QUEUED').length,
    pending: checks.filter((c) => c.status === 'QUEUED').length,
    checks,
    lastRefreshedAt: checksData.syncedAt || pr.syncedAt || null,
    allTerminal,
  };

  const orchestrationRuns: PersistedOrchestrationRun[] = pr.orchestrationRuns ?? [];
  const pushApprovals: PersistedPushApproval[] = pr.pushApprovals ?? [];
  const pushExecutions: PersistedPushExecution[] = pr.pushExecutions ?? [];
  const latestVerification: ResolvedVerificationEvidence | null = pr.latestVerification ?? null;
  const qualityGate: ResolvedSonarQubeEvidence | null = pr.qualityGate ?? null;
  const currentHeadQualityGate: QualityGateEvaluation | null =
    pr.currentHeadQualityGate ?? checksData.qualityGate ?? null;

  const statusCard = buildPrStatusCardViewModel({
    currentHeadSha: pr.headSha,
    ciOverallStatus: overallStatus,
    latestVerification,
    qualityGate,
    currentHeadQualityGate,
    orchestrationRuns,
    pushApprovals,
    pushExecutions,
    taskStatuses: pr.taskStatuses ?? [],
  });

  return {
    prNumber: pr.prNumber ?? prNumber,
    title: pr.title ?? `Pull Request #${prNumber}`,
    owner: pr.owner ?? '',
    repo: pr.repo ?? '',
    headBranch: pr.headBranch ?? '',
    baseBranch: pr.baseBranch ?? '',
    headSha: pr.headSha ?? '',
    prStatus: pr.state ?? 'open',
    url: pr.url ?? '',
    ciState,
    statusCard,
    latestVerification,
    qualityGate,
    currentHeadQualityGate,
    orchestrationRuns,
    pushApprovals,
    pushExecutions,
  };
}

function badgeColor(status: string): string {
  switch (status.toLowerCase()) {
    case 'open':
      return 'accent';
    case 'closed':
      return 'neutral';
    case 'passing':
    case 'success':
    case 'passed':
    case 'succeeded':
    case 'completed':
    case 'approved':
    case 'pushed':
      return 'success';
    case 'failing':
    case 'failure':
    case 'failed':
    case 'rejected':
      return 'danger';
    case 'waiting_approval':
    case 'pending':
      return 'warning';
    case 'running':
    case 'in progress':
    case 'in_progress':
    case 'queued':
      return 'info';
    default:
      return 'neutral';
  }
}

function checkIcon(status: string): string {
  switch (status.toUpperCase()) {
    case 'SUCCESS':
      return '✓';
    case 'FAILURE':
      return '✗';
    case 'IN PROGRESS':
      return '⟳';
    case 'QUEUED':
      return '○';
    case 'CANCELLED':
      return '−';
    case 'SKIPPED':
      return '~';
    default:
      return '?';
  }
}

export default function PrDetailPage({
  params,
}: {
  params: { prNumber: string };
}) {
  const prNumber = parseInt(params.prNumber, 10);
  const [data, setData] = useState<PageData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const d = await fetchPageData(prNumber);
      setData(d);
      setLoadError(null);
      setRefreshError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load PR details');
    }
  }, [prNumber]);

  useEffect(() => {
    reload();
  }, [reload]);

  const handleRefreshChecks = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      const resp = await fetch(`/api/prs/${prNumber}/refresh`, { method: 'POST' });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        setRefreshError(err.error || 'Unable to fetch latest checks');
        return;
      }
      await resp.json();
      const d = await fetchPageData(prNumber);
      setData(d);
    } catch {
      setRefreshError('Unable to fetch latest checks');
    } finally {
      setRefreshing(false);
    }
  };

  if (loadError && !data) {
    return (
      <div className="pr-detail-page">
        <div className="card">
          <h2>Could not load pull request</h2>
          <p className="small muted">{loadError}</p>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="pr-detail-page">
        <div className="stack" aria-busy="true" aria-label="Loading">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="skeleton" style={{ height: 44, opacity: 1 - i * 0.16 }} />
          ))}
        </div>
      </div>
    );
  }

  const { ciState, statusCard, orchestrationRuns, pushApprovals, pushExecutions } = data;
  const latestRun = orchestrationRuns[0] ?? null;

  const ciLabel =
    ciState.overallStatus === 'SUCCESS'
      ? 'PASSING'
      : ciState.overallStatus === 'FAILURE'
        ? 'FAILING'
        : ciState.overallStatus === 'IN PROGRESS'
          ? 'RUNNING'
          : 'UNKNOWN';

  const statusHeadline =
    statusCard.pushStatus === 'completed'
      ? 'Fix pushed'
      : statusCard.approvalStatus === 'pending'
        ? 'Human approval required before push'
        : statusCard.approvalStatus === 'rejected'
          ? 'Approval rejected'
          : statusCard.pushStatus === 'failed'
            ? 'Push failed'
            : latestRun?.status === 'running' || latestRun?.status === 'queued'
              ? 'Workflow running'
              : latestRun?.status === 'failed'
                ? 'Workflow failed'
                : 'Pull request status';

  const statusExplanation =
    statusCard.pushStatus === 'completed'
      ? 'The human-approved fix has been pushed. PR Nightwatch never merges pull requests.'
      : statusCard.approvalStatus === 'pending'
        ? 'Approval is required before the verified fix is pushed to the PR branch.'
        : 'Verification and SonarQube quality gate results reflect recorded PR Nightwatch evidence.';

  return (
    <div className="pr-detail-page">
      <div className="page-header">
        <div className="row" style={{ marginBottom: 5, gap: 12, flexWrap: 'wrap' }}>
          <h1 style={{ margin: 0 }}>
            #{data.prNumber} {data.title}
          </h1>
          <span className={`badge ${badgeColor(data.prStatus)}`}>
            {data.prStatus.charAt(0).toUpperCase() + data.prStatus.slice(1)}
          </span>
          <span className={`badge ${badgeColor(ciLabel)}`}>{ciLabel}</span>
        </div>
        <div className="page-subtitle row pr-detail-meta">
          {data.owner && data.repo ? (
            <span>
              {data.owner} / {data.repo}
            </span>
          ) : null}
          {data.headBranch && data.baseBranch ? (
            <span className="mono">
              {data.headBranch} → {data.baseBranch}
            </span>
          ) : null}
          <span className="mono">{shortSha(data.headSha)}</span>
        </div>
      </div>

      <div
        className={`card pr-action-panel ${statusCard.pushStatus === 'completed' ? 'pr-action-pushed' : ''}`}
        role="region"
        aria-label="Pull request status and actions"
      >
        <div className="spread" style={{ alignItems: 'flex-start', gap: 16 }}>
          <div style={{ minWidth: 0 }}>
            <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0 }}>{statusHeadline}</h2>
              <span className={`badge ${statusCard.pushVariant}`}>
                <span className="badge-dot"></span>
                {statusCard.pushLabel}
              </span>
              {statusCard.approvalStatus !== 'none' ? (
                <span className={`badge ${statusCard.approvalVariant}`}>
                  <span className="badge-dot"></span>
                  {statusCard.approvalLabel}
                </span>
              ) : null}
            </div>

            <div className="row small" style={{ gap: 16, marginTop: 10, flexWrap: 'wrap' }}>
              <span className="row" style={{ gap: 6 }}>
                <span className="muted">Verification:</span>
                <span className={`badge ${statusCard.verificationVariant}`}>
                  <span className="badge-dot"></span>
                  {statusCard.verificationLabel}
                </span>
                {statusCard.verificationHeadSha ? (
                  <span className="mono muted">{shortSha(statusCard.verificationHeadSha)}</span>
                ) : null}
                {statusCard.verificationRunId ? (
                  <Link href={`/workflows/${statusCard.verificationRunId}`} className="mono link-accent">
                    {statusCard.verificationRunId}
                  </Link>
                ) : null}
              </span>

              <span className="row" style={{ gap: 6 }}>
                <span className="muted">SonarQube quality gate:</span>
                <span className={`badge ${statusCard.sonarVariant}`}>
                  <span className="badge-dot"></span>
                  {statusCard.sonarLabel}
                </span>
                {statusCard.sonarHeadSha ? (
                  <span className="mono muted">{shortSha(statusCard.sonarHeadSha)}</span>
                ) : null}
                {statusCard.sonarRunId ? (
                  <Link href={`/workflows/${statusCard.sonarRunId}`} className="mono link-accent">
                    {statusCard.sonarRunId}
                  </Link>
                ) : null}
              </span>
            </div>

            {statusCard.newCommitChecksRunning ? (
              <p className="small muted" style={{ margin: '8px 0 0' }}>
                New pushed commit <span className="mono">{shortSha(statusCard.newCommitHeadSha)}</span>{' '}
                has GitHub checks currently <strong>RUNNING</strong>. Above Verification and SonarQube
                results reflect the authorized PR Nightwatch evidence for the pushed fix.
              </p>
            ) : null}

            <p className="small muted" style={{ margin: '10px 0 0', maxWidth: '85ch' }}>
              {statusExplanation}
            </p>
          </div>
        </div>
      </div>

      <details className="collapse pr-technical-details" open>
        <summary>Technical details</summary>
        <div className="pr-technical-details-body">
          <div className="section">
            <div className="section-title">Workflow execution</div>
            {orchestrationRuns.length > 0 ? (
              <div className="stack">
                {orchestrationRuns.map((run, idx) => (
                  <div
                    key={run.omegaRunId}
                    className={`card workflow-run-card ${idx === 0 ? 'workflow-run-latest' : ''}`}
                  >
                    <div className="workflow-run-header">
                      <div className="workflow-run-header-left">
                        <div className="workflow-run-title-row">
                          {idx === 0 ? <span className="badge accent">Latest</span> : null}
                          <Link href={`/workflows/${run.omegaRunId}`} className="mono small link-accent">
                            {run.omegaRunId}
                          </Link>
                          <span className={`badge ${badgeColor(run.status)}`}>
                            <span className="badge-dot"></span>
                            {run.status}
                          </span>
                        </div>
                        <div className="workflow-run-meta">
                          <span>
                            Started {run.startedAt ? new Date(run.startedAt).toLocaleString() : new Date(run.createdAt).toLocaleString()}
                          </span>
                          {run.currentStage ? (
                            <>
                              <span className="meta-sep" aria-hidden="true">·</span>
                              <span>Stage: {run.currentStage}</span>
                            </>
                          ) : null}
                          {run.approvalDecision ? (
                            <>
                              <span className="meta-sep" aria-hidden="true">·</span>
                              <span>Approval: {run.approvalDecision}</span>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="card">
                <p className="small muted" style={{ margin: 0 }}>
                  No orchestration workflow runs recorded for this PR.
                </p>
              </div>
            )}
          </div>

          <div className="section">
            <div className="section-title">GitHub Checks</div>
            <div className="card">
              <div className="row small" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 8 }}>
                <span>
                  Overall: <span className={`badge ${badgeColor(ciLabel)}`}>{ciLabel}</span>
                </span>
                <span>
                  Passing: <strong>{ciState.passing}</strong>
                </span>
                <span>
                  Failing: <strong>{ciState.failing}</strong>
                </span>
                <span>
                  Running: <strong>{ciState.running}</strong>
                </span>
              </div>
              {refreshError && (
                <div className="row small" style={{ marginBottom: 8, color: '#dc2626' }}>
                  Unable to fetch latest checks — displayed results may be outdated.
                </div>
              )}
              {ciState.checks.length > 0 ? (
                <div className="table-wrap" style={{ marginBottom: 8 }}>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Status</th>
                        <th>Conclusion</th>
                        <th>SHA</th>
                        <th>Started</th>
                        <th>Completed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ciState.checks.map((check) => (
                        <tr key={check.id}>
                          <td className="cell-title">{check.name}</td>
                          <td>
                            <span className={`badge ${badgeColor(check.status)}`}>
                              <span className="badge-dot"></span>
                              {checkIcon(check.status)} {check.status}
                            </span>
                          </td>
                          <td>{check.conclusion || '—'}</td>
                          <td className="mono small">{shortSha(check.headSha)}</td>
                          <td className="small mono muted">
                            {check.startedAt ? new Date(check.startedAt).toLocaleTimeString() : '—'}
                          </td>
                          <td className="small mono muted">
                            {check.completedAt ? new Date(check.completedAt).toLocaleTimeString() : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="small muted">No check results available.</p>
              )}
              <div className="row small" style={{ gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                <button
                  onClick={handleRefreshChecks}
                  disabled={refreshing}
                  className="button small secondary"
                  style={{ padding: '4px 10px' }}
                >
                  {refreshing ? 'Refreshing…' : 'Refresh checks'}
                </button>
                <span className="muted">
                  Last refreshed:{' '}
                  {ciState.lastRefreshedAt ? new Date(ciState.lastRefreshedAt).toLocaleString() : 'never'}
                </span>
                <span className="mono muted">SHA: {shortSha(data.headSha)}</span>
              </div>
            </div>
          </div>

          <div className="two-col section">
            <div>
              <div className="section-title">Quality gate</div>
              <div className="card">
                <div className="row small" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 8 }}>
                  <span>
                    Check: <strong>{statusCard.sonarCheckName ?? 'SonarQube Quality Gate'}</strong>
                  </span>
                  <span>
                    Status:{' '}
                    <span className={`badge ${statusCard.sonarVariant}`}>{statusCard.sonarLabel}</span>
                  </span>
                  {statusCard.sonarHeadSha ? (
                    <span className="mono muted">SHA: {shortSha(statusCard.sonarHeadSha)}</span>
                  ) : null}
                </div>
                {data.qualityGate?.reason ? (
                  <p className="small muted" style={{ margin: '4px 0 0' }}>
                    {data.qualityGate.reason}
                  </p>
                ) : null}
                {statusCard.sonarDetailsUrl ? (
                  <p className="small" style={{ margin: '8px 0 0' }}>
                    <a
                      href={statusCard.sonarDetailsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="link-accent"
                    >
                      View details on SonarQube
                    </a>
                  </p>
                ) : null}
              </div>
            </div>

            <div>
              <div className="section-title">Repair outcomes</div>
              <div className="table-wrap" style={{ marginBottom: 14 }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Approval decision</th>
                      <th>Decided</th>
                      <th>By</th>
                      <th>Head SHA</th>
                      <th>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pushApprovals.length > 0 ? (
                      pushApprovals.map((approval) => (
                        <tr key={approval.id}>
                          <td>
                            <span className={`badge ${badgeColor(approval.decision)}`}>
                              <span className="badge-dot"></span>
                              {approval.decision.toUpperCase()}
                            </span>
                          </td>
                          <td className="small">{new Date(approval.decidedAt).toLocaleString()}</td>
                          <td className="small">{approval.approvedBy ?? '—'}</td>
                          <td className="mono small">{shortSha(approval.headSha)}</td>
                          <td className="small muted">{approval.reason ?? '—'}</td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={5} className="small muted">
                          No approval decisions recorded.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Push status</th>
                      <th>Original head</th>
                      <th>Updated head</th>
                      <th>Mode</th>
                      <th>When</th>
                      <th>Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pushExecutions.length > 0 ? (
                      pushExecutions.map((exec) => (
                        <tr key={exec.id}>
                          <td>
                            <span className={`badge ${badgeColor(exec.status)}`}>
                              <span className="badge-dot"></span>
                              {exec.status.toUpperCase()}
                            </span>
                          </td>
                          <td className="mono small">{shortSha(exec.originalHeadSha)}</td>
                          <td className="mono small">{shortSha(exec.pushedCommitSha)}</td>
                          <td className="small">
                            {exec.autonomous ? 'autonomous' : 'human-approved'}
                          </td>
                          <td className="small">{new Date(exec.createdAt).toLocaleString()}</td>
                          <td className="small muted">{exec.errorMessage ?? '—'}</td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={6} className="small muted">
                          No push executions recorded.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </details>
    </div>
  );
}
