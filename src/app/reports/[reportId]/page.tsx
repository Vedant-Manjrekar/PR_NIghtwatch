import Link from "next/link";
import { notFound } from "next/navigation";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { NightlyReportsRepository } from "@/db/repositories/nightly-reports";
import { formatTimestamp, shortSha } from "@/lib/dashboard/format";
import { formatReportDate } from "@/lib/reports/presentation";
import { NightlyReportBriefing } from "@/components/nightly-report-briefing";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState, ErrorNote } from "@/components/states";

export const dynamic = "force-dynamic";

function CountRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="kv-item">
      <div className="kv-key">{label}</div>
      <div className="kv-value">{value}</div>
    </div>
  );
}

export default async function NightlyReportDetailPage({
  params,
}: {
  params: { reportId: string };
}) {
  const reportId = Number.parseInt(params.reportId, 10);
  if (!Number.isInteger(reportId) || reportId <= 0) {
    notFound();
  }

  let report = null;
  let error: string | null = null;
  try {
    const config = loadConfig();
    report = new NightlyReportsRepository(getDb(config.databasePath)).findById(reportId);
  } catch (loadError) {
    error = loadError instanceof Error ? loadError.message : String(loadError);
  }
  if (error) {
    return <ErrorNote title="Could not load nightly report">{error}</ErrorNote>;
  }
  if (!report) {
    notFound();
  }

  const { summary } = report;

  const technicalExtra = (
    <>
      <div className="nightly-extra-block">
        <div className="nightly-extra-title">Repository activity</div>
        <div className="kv-grid">
          <CountRow label="PRs tracked" value={summary.activity.prsTracked} />
          <CountRow
            label="PRs with monitoring activity"
            value={summary.activity.prsWithMonitoringActivity}
          />
          <CountRow label="New PRs detected" value={summary.activity.newPrsDetected} />
          <CountRow
            label="New failures detected"
            value={summary.activity.newFailuresDetected}
          />
          <CountRow label="PRs investigated" value={summary.activity.prsInvestigated} />
          <CountRow label="Fixes proposed (workspaces)" value={summary.activity.fixesProposed} />
        </div>
      </div>

      <div className="nightly-extra-block">
        <div className="nightly-extra-title">Repair outcomes</div>
        <div className="kv-grid">
          <CountRow label="Verified (passed)" value={summary.repairOutcomes.fixesVerified} />
          <CountRow
            label="Rejected by verification"
            value={summary.repairOutcomes.fixesFailedVerification}
          />
          <CountRow
            label="Inconclusive verifications"
            value={summary.repairOutcomes.fixesInconclusive}
          />
          <CountRow
            label="Approval requests raised"
            value={summary.repairOutcomes.approvalsRequested}
          />
          <CountRow
            label="Pushes rejected"
            value={summary.repairOutcomes.pushesRejected}
          />
          <CountRow label="Pushes failed" value={summary.repairOutcomes.pushesFailed} />
          <CountRow
            label="Interrupted / stale workflows"
            value={summary.repairOutcomes.interruptedWorkflows}
          />
        </div>

        <div className="nightly-extra-title">Successfully pushed fixes</div>
        {summary.highlights.pushedFixes.length === 0 ? (
          <EmptyState
            title="No fixes were pushed in this period"
            hint="Pushed fixes require a pushed push_execution record — proposed or verified fixes alone never count."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>PR</th>
                  <th>Original head</th>
                  <th>Updated head</th>
                  <th>Workspace</th>
                  <th>Approval</th>
                  <th>Pushed</th>
                </tr>
              </thead>
              <tbody>
                {summary.highlights.pushedFixes.map((fix) => (
                  <tr key={`${fix.prNumber}-${fix.pushedAt}-${fix.workspaceId}`}>
                    <td className="cell-title">
                      {fix.prNumber !== null ? (
                        <Link
                          href={`/pull-requests/${fix.prNumber}`}
                          className="link-accent"
                        >
                          #{fix.prNumber} {fix.prTitle ?? ""}
                        </Link>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="mono small">{shortSha(fix.originalHeadSha)}</td>
                    <td className="mono small">
                      {fix.pushedCommitSha ? shortSha(fix.pushedCommitSha) : "—"}
                    </td>
                    <td className="mono small muted">{fix.workspaceId}</td>
                    <td className="small">
                      {fix.approval ? (
                        <span className="row" style={{ gap: 6 }}>
                          <StatusBadge status={fix.approval.decision} />
                          <span className="muted">
                            {fix.approval.approvedBy ?? "—"}
                          </span>
                        </span>
                      ) : fix.autonomous ? (
                        <span className="badge neutral">autonomous</span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="small">{formatTimestamp(fix.pushedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="nightly-extra-title">Unsuccessful verifications</div>
        {summary.highlights.failedVerifications.length === 0 ? (
          <EmptyState title="No failed or inconclusive verifications in this period" />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>PR</th>
                  <th>Workspace</th>
                  <th>Overall</th>
                  <th>Deps</th>
                  <th>Tests</th>
                  <th>Lint</th>
                  <th>Fix validation</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {summary.highlights.failedVerifications.map((item) => (
                  <tr
                    key={`${item.prNumber}-${item.workspaceId}-${item.createdAt}`}
                  >
                    <td className="cell-title">
                      <Link
                        href={`/pull-requests/${item.prNumber}`}
                        className="link-accent"
                      >
                        #{item.prNumber} {item.prTitle ?? ""}
                      </Link>
                    </td>
                    <td className="mono small muted">{item.workspaceId}</td>
                    <td>
                      <StatusBadge status={item.overallStatus} />
                    </td>
                    <td className="small">{item.dependencyStatus}</td>
                    <td className="small">{item.testStatus}</td>
                    <td className="small">{item.lintStatus}</td>
                    <td className="small">{item.fixValidationStatus}</td>
                    <td className="small">{formatTimestamp(item.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {summary.highlights.failedWorkflows.length > 0 ? (
          <>
            <div className="nightly-extra-title">Failed workflows</div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>PR</th>
                    <th>Error</th>
                    <th>Settled</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.highlights.failedWorkflows.map((item) => (
                    <tr key={item.omegaRunId}>
                      <td>
                        <Link
                          href={`/workflows/${item.omegaRunId}`}
                          className="link-accent mono small"
                        >
                          {item.omegaRunId}
                        </Link>
                      </td>
                      <td className="small">
                        {item.prNumber !== null ? `#${item.prNumber}` : "—"}
                      </td>
                      <td className="small muted">
                        {item.lastErrorMessage ?? item.lastErrorCode ?? "—"}
                      </td>
                      <td className="small">{formatTimestamp(item.settledAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </div>

      <div className="nightly-extra-block">
        <div className="nightly-extra-title">Human intervention</div>
        <div className="kv-grid">
          <CountRow
            label="Approvals requested"
            value={summary.humanIntervention.approvalsRequested}
          />
          <CountRow
            label="Approvals granted"
            value={summary.humanIntervention.approvalsGranted}
          />
          <CountRow
            label="Approvals rejected"
            value={summary.humanIntervention.approvalsRejected}
          />
          <CountRow
            label="Waiting for a human decision (now)"
            value={summary.humanIntervention.waitingForHumanDecision}
          />
        </div>

        <div className="nightly-extra-title">Decisions recorded in this period</div>
        {summary.humanIntervention.decisions.length === 0 ? (
          <EmptyState title="No approval decisions were recorded in this period" />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Decision</th>
                  <th>PR</th>
                  <th>Decided</th>
                  <th>By</th>
                  <th>Verification</th>
                  <th>Push outcome</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {summary.humanIntervention.decisions.map((item) => (
                  <tr key={item.approvalRecordId}>
                    <td>
                      <StatusBadge status={item.decision} />
                    </td>
                    <td className="cell-title">
                      <Link
                        href={`/pull-requests/${item.prNumber}`}
                        className="link-accent"
                      >
                        #{item.prNumber} {item.prTitle ?? ""}
                      </Link>
                    </td>
                    <td className="small">{formatTimestamp(item.decidedAt)}</td>
                    <td className="small">{item.approvedBy ?? "—"}</td>
                    <td className="small">
                      {item.verificationOverallStatus ? (
                        <StatusBadge status={item.verificationOverallStatus} />
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="small">
                      {item.pushOutcome ? (
                        <span className="row" style={{ gap: 6 }}>
                          <StatusBadge status={item.pushOutcome.status} />
                          {item.pushOutcome.pushedCommitSha ? (
                            <span className="mono muted">
                              {shortSha(item.pushOutcome.pushedCommitSha)}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="muted">no push record</span>
                      )}
                    </td>
                    <td className="small muted">{item.reason ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {summary.humanIntervention.pendingNow.length > 0 ? (
          <>
            <div className="nightly-extra-title">
              Still waiting for a human decision (at generation time)
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>PR</th>
                    <th>Verification</th>
                    <th>Waiting since</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.humanIntervention.pendingNow.map((item) => (
                    <tr key={item.omegaRunId}>
                      <td>
                        <Link
                          href={`/workflows/${item.omegaRunId}`}
                          className="link-accent mono small"
                        >
                          {item.omegaRunId}
                        </Link>
                      </td>
                      <td className="small">
                        {item.prNumber !== null ? (
                          <Link
                            href={`/pull-requests/${item.prNumber}`}
                            className="link-accent"
                          >
                            #{item.prNumber} {item.prTitle ?? ""}
                          </Link>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="small">
                        {item.verificationOverallStatus ? (
                          <StatusBadge status={item.verificationOverallStatus} />
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="small">{formatTimestamp(item.waitingSince)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </div>

      <div className="nightly-extra-block">
        <div className="nightly-extra-title">Reliability</div>
        <div className="kv-grid">
          <CountRow
            label="Runner jobs created"
            value={summary.reliability.runnerJobsCreated}
          />
          <CountRow
            label="Jobs succeeded"
            value={summary.reliability.runnerJobsSucceeded}
          />
          <CountRow label="Jobs failed" value={summary.reliability.runnerJobsFailed} />
          <CountRow
            label="Jobs exhausted"
            value={summary.reliability.runnerJobsExhausted}
          />
          <CountRow label="Job retries" value={summary.reliability.runnerJobRetries} />
          <CountRow
            label="Workflows interrupted"
            value={summary.reliability.recoveryEvents.workflowInterrupted}
          />
          <CountRow
            label="Runs marked stale"
            value={summary.reliability.recoveryEvents.markedStale}
          />
          <CountRow
            label="Workflows resumed"
            value={summary.reliability.recoveryEvents.workflowResumed}
          />
          <CountRow
            label="Monitoring run failures"
            value={summary.reliability.monitoringRunFailures}
          />
        </div>
        <div className="faint small" style={{ marginTop: 10 }}>
          Runner availability is live-only (in-memory health server) and is not
          persisted, so it is intentionally omitted rather than estimated.
        </div>
        {summary.reliability.lastSystemError ? (
          <div className="small" style={{ marginTop: 10 }}>
            <div className="kv-key" style={{ marginBottom: 3 }}>
              Last system error ({summary.reliability.lastSystemError.source},{" "}
              {formatTimestamp(summary.reliability.lastSystemError.at)})
            </div>
            <div className="mono muted" style={{ wordBreak: "break-word" }}>
              {summary.reliability.lastSystemError.message}
            </div>
          </div>
        ) : null}
      </div>
    </>
  );

  return (
    <div>
      <div className="page-header">
        <div className="row" style={{ marginBottom: 5 }}>
          <Link href="/reports" className="link-accent small">
            ← Nightly Reports
          </Link>
        </div>
        <h1 style={{ fontSize: 20 }}>
          Nightly report — {formatReportDate(report.reportDate)}
        </h1>
        <div className="page-subtitle small">
          Report for {report.reportDate}
        </div>
      </div>

      <NightlyReportBriefing report={report} technicalExtra={technicalExtra} />
    </div>
  );
}
