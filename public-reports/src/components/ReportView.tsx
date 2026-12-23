import {
  formatReportDate,
  formatTimestamp,
  shortSha,
  statusTone,
} from "@/lib/format";
import type { SanitizedNightlyReport } from "@/types/report";
import { EmptyState } from "./States";

function Badge({
  label,
  tone,
}: {
  label: string;
  tone: "success" | "danger" | "warning" | "neutral";
}) {
  return (
    <span className={`badge ${tone}`}>
      <span className="badge-dot" />
      {label}
    </span>
  );
}

function MetricCard({
  label,
  value,
  hint,
  tone = "neutral",
}: {
  label: string;
  value: number | string;
  hint: string;
  tone?: "success" | "warning" | "danger" | "neutral";
}) {
  const activeTone =
    typeof value === "number" && value > 0 ? tone : "neutral";
  return (
    <div className={`metric-card ${activeTone}`}>
      <div className="metric-value">{value}</div>
      <div className="metric-label">{label}</div>
      <div className="metric-hint">{hint}</div>
    </div>
  );
}

export function ReportView({
  report,
  isLatest = false,
}: {
  report: SanitizedNightlyReport;
  isLatest?: boolean;
}) {
  const { summary, qualityGate } = report;
  const { activity, repairOutcomes, humanIntervention, reliability, highlights } =
    summary;
  const repoLabel =
    report.repository.owner && report.repository.repo
      ? `${report.repository.owner}/${report.repository.repo}`
      : "Repository not set";

  return (
    <div className="report-shell">
      <div className="report-meta-banner">
        <div className="report-meta-top">
          <div className="report-title-group">
            {isLatest ? <span className="pill accent">Latest report</span> : null}
            <h2>{formatReportDate(report.reportDate)}</h2>
            <span className="mono muted small">{repoLabel}</span>
          </div>
          <span className="pill neutral">Source: {report.generationSource}</span>
        </div>

        <div className="meta-grid">
          <div className="meta-item">
            <span className="meta-label">Reporting period (UTC)</span>
            <span className="mono small">
              {formatTimestamp(report.periodStart)} →{" "}
              {formatTimestamp(report.periodEnd)}
            </span>
          </div>
          <div className="meta-item">
            <span className="meta-label">Timezone</span>
            <span className="mono small">{report.timezone}</span>
          </div>
          <div className="meta-item">
            <span className="meta-label">Generated at</span>
            <span className="mono small">{formatTimestamp(report.generatedAt)}</span>
          </div>
          <div className="meta-item">
            <span className="meta-label">Snapshot exported</span>
            <span className="mono small">{formatTimestamp(report.exportedAt)}</span>
          </div>
        </div>
      </div>

      <section className="section">
        <h3 className="section-title">Overnight summary</h3>
        <div className="metrics-grid">
          <MetricCard
            label="PRs monitored"
            value={activity.prsWithMonitoringActivity}
            hint={`${activity.prsTracked} tracked · ${activity.newPrsDetected} new`}
          />
          <MetricCard
            label="Issues detected"
            value={activity.newFailuresDetected}
            hint={`${activity.prsInvestigated} PRs investigated`}
            tone={activity.newFailuresDetected > 0 ? "warning" : "neutral"}
          />
          <MetricCard
            label="Fixes attempted"
            value={activity.fixesProposed}
            hint="Workspace fixes prepared by Tirion"
          />
          <MetricCard
            label="Fixes verified"
            value={repairOutcomes.fixesVerified}
            hint={`${repairOutcomes.fixesFailedVerification} failed · ${repairOutcomes.fixesInconclusive} inconclusive`}
            tone="success"
          />
          <MetricCard
            label="Fixes pushed"
            value={repairOutcomes.fixesPushed}
            hint={`${repairOutcomes.pushesRejected} rejected · ${repairOutcomes.pushesFailed} failed`}
            tone="success"
          />
          <MetricCard
            label="Pending approvals"
            value={repairOutcomes.fixesAwaitingApproval}
            hint={`${humanIntervention.approvalsGranted} granted · ${humanIntervention.approvalsRejected} rejected`}
            tone="warning"
          />
          <MetricCard
            label="Workflow failures"
            value={repairOutcomes.failedWorkflows}
            hint="Orchestration runs ended in failure"
            tone="danger"
          />
          <MetricCard
            label="Recovery activity"
            value={
              repairOutcomes.interruptedWorkflows +
              reliability.recoveryEvents.workflowResumed
            }
            hint={`${reliability.recoveryEvents.workflowInterrupted} interrupted · ${reliability.recoveryEvents.markedStale} stale · ${reliability.recoveryEvents.workflowResumed} resumed`}
            tone="warning"
          />
        </div>
      </section>

      <section className="section">
        <div className="section-head">
          <h3 className="section-title">SonarQube quality gate</h3>
          <div className="row-wrap">
            <Badge
              label={`${qualityGate.passed} passed`}
              tone={qualityGate.passed > 0 ? "success" : "neutral"}
            />
            <Badge
              label={`${qualityGate.failed} failed`}
              tone={qualityGate.failed > 0 ? "danger" : "neutral"}
            />
            {qualityGate.pending > 0 ? (
              <Badge label={`${qualityGate.pending} pending`} tone="warning" />
            ) : null}
          </div>
        </div>
        {qualityGate.checks.length === 0 ? (
          <EmptyState
            title="No SonarQube quality gate checks recorded in this period"
            hint="Only quality gate checks observed inside the reporting window are shown."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>PR</th>
                  <th>Check</th>
                  <th>Status</th>
                  <th>Conclusion</th>
                  <th>Head SHA</th>
                  <th>Observed</th>
                </tr>
              </thead>
              <tbody>
                {qualityGate.checks.map((check, idx) => (
                  <tr key={`${check.prNumber}-${check.headSha}-${idx}`}>
                    <td className="mono">#{check.prNumber}</td>
                    <td>
                      {check.detailsUrl ? (
                        <a
                          href={check.detailsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="link"
                        >
                          {check.name}
                        </a>
                      ) : (
                        check.name
                      )}
                    </td>
                    <td>
                      <Badge label={check.status} tone={statusTone(check.status)} />
                    </td>
                    <td>
                      <Badge
                        label={check.conclusion ?? "—"}
                        tone={statusTone(check.conclusion)}
                      />
                    </td>
                    <td className="mono small">{shortSha(check.headSha)}</td>
                    <td className="small">{formatTimestamp(check.observedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section">
        <h3 className="section-title">Fixes pushed</h3>
        {highlights.pushedFixes.length === 0 ? (
          <EmptyState
            title="No fixes were pushed in this period"
            hint="Only verified fixes with a completed push execution are listed."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>PR</th>
                  <th>Original SHA</th>
                  <th>Pushed SHA</th>
                  <th>Approval</th>
                  <th>Pushed at</th>
                </tr>
              </thead>
              <tbody>
                {highlights.pushedFixes.map((fix) => (
                  <tr key={`${fix.prNumber}-${fix.pushedAt}-${fix.workspaceId}`}>
                    <td>
                      <strong>#{fix.prNumber}</strong>{" "}
                      <span className="muted">{fix.prTitle ?? ""}</span>
                    </td>
                    <td className="mono small">{shortSha(fix.originalHeadSha)}</td>
                    <td className="mono small">{shortSha(fix.pushedCommitSha)}</td>
                    <td>
                      {fix.approval ? (
                        <Badge
                          label={`${fix.approval.decision}${
                            fix.approval.approvedBy
                              ? ` · ${fix.approval.approvedBy}`
                              : ""
                          }`}
                          tone={statusTone(fix.approval.decision)}
                        />
                      ) : fix.autonomous ? (
                        <Badge label="autonomous" tone="neutral" />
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
      </section>

      <section className="section">
        <h3 className="section-title">Pending approvals &amp; decisions</h3>
        {humanIntervention.pendingNow.length === 0 &&
        humanIntervention.decisions.length === 0 ? (
          <EmptyState title="No pending approvals or human decisions in this period" />
        ) : (
          <div className="stack">
            {humanIntervention.pendingNow.length > 0 ? (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Run ID</th>
                      <th>PR</th>
                      <th>Verification</th>
                      <th>Waiting since</th>
                    </tr>
                  </thead>
                  <tbody>
                    {humanIntervention.pendingNow.map((item) => (
                      <tr key={item.omegaRunId}>
                        <td className="mono small">{item.omegaRunId}</td>
                        <td>
                          {item.prNumber !== null ? `#${item.prNumber}` : "—"}{" "}
                          <span className="muted">{item.prTitle ?? ""}</span>
                        </td>
                        <td>
                          <Badge
                            label={item.verificationOverallStatus ?? "unknown"}
                            tone={statusTone(item.verificationOverallStatus)}
                          />
                        </td>
                        <td className="small">{formatTimestamp(item.waitingSince)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}

            {humanIntervention.decisions.length > 0 ? (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Decision</th>
                      <th>PR</th>
                      <th>By</th>
                      <th>Push outcome</th>
                      <th>Decided at</th>
                    </tr>
                  </thead>
                  <tbody>
                    {humanIntervention.decisions.map((item) => (
                      <tr key={item.approvalRecordId}>
                        <td>
                          <Badge
                            label={item.decision}
                            tone={statusTone(item.decision)}
                          />
                        </td>
                        <td>
                          <strong>#{item.prNumber}</strong>{" "}
                          <span className="muted">{item.prTitle ?? ""}</span>
                        </td>
                        <td className="small">{item.approvedBy ?? "—"}</td>
                        <td className="small">
                          {item.pushOutcome ? (
                            <Badge
                              label={item.pushOutcome.status}
                              tone={statusTone(item.pushOutcome.status)}
                            />
                          ) : (
                            <span className="muted">No push</span>
                          )}
                        </td>
                        <td className="small">{formatTimestamp(item.decidedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        )}
      </section>

      <section className="section">
        <h3 className="section-title">Workflow failures</h3>
        {highlights.failedWorkflows.length === 0 ? (
          <EmptyState title="No workflow failures recorded in this period" />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Run ID</th>
                  <th>PR</th>
                  <th>Error</th>
                  <th>Settled at</th>
                </tr>
              </thead>
              <tbody>
                {highlights.failedWorkflows.map((wf) => (
                  <tr key={wf.omegaRunId}>
                    <td className="mono small">{wf.omegaRunId}</td>
                    <td>{wf.prNumber !== null ? `#${wf.prNumber}` : "—"}</td>
                    <td className="small muted">
                      {wf.lastErrorMessage ?? wf.lastErrorCode ?? "—"}
                    </td>
                    <td className="small">{formatTimestamp(wf.settledAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section">
        <h3 className="section-title">Pull-the-plug recovery &amp; runner reliability</h3>
        <div className="kv-grid">
          <div className="kv-item">
            <span className="kv-key">Interrupted / stale workflows</span>
            <span className="kv-val">{repairOutcomes.interruptedWorkflows}</span>
          </div>
          <div className="kv-item">
            <span className="kv-key">Workflow interrupted events</span>
            <span className="kv-val">
              {reliability.recoveryEvents.workflowInterrupted}
            </span>
          </div>
          <div className="kv-item">
            <span className="kv-key">Marked stale events</span>
            <span className="kv-val">{reliability.recoveryEvents.markedStale}</span>
          </div>
          <div className="kv-item">
            <span className="kv-key">Workflows resumed</span>
            <span className="kv-val">
              {reliability.recoveryEvents.workflowResumed}
            </span>
          </div>
          <div className="kv-item">
            <span className="kv-key">Runner jobs (ok / total)</span>
            <span className="kv-val">
              {reliability.runnerJobsSucceeded} / {reliability.runnerJobsCreated}
            </span>
          </div>
          <div className="kv-item">
            <span className="kv-key">Runner jobs failed / exhausted</span>
            <span className="kv-val">
              {reliability.runnerJobsFailed} / {reliability.runnerJobsExhausted}
            </span>
          </div>
          <div className="kv-item">
            <span className="kv-key">Job retries</span>
            <span className="kv-val">{reliability.runnerJobRetries}</span>
          </div>
          <div className="kv-item">
            <span className="kv-key">Monitoring run failures</span>
            <span className="kv-val">{reliability.monitoringRunFailures}</span>
          </div>
        </div>
        {reliability.lastSystemError ? (
          <div className="system-error-note">
            <div className="small muted">
              Last system error ({reliability.lastSystemError.source} ·{" "}
              {formatTimestamp(reliability.lastSystemError.at)})
            </div>
            <div className="mono small">{reliability.lastSystemError.message}</div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
