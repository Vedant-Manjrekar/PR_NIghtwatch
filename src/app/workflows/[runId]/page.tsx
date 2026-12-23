import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import {
  getOrchestrationRunDetail,
  listOrchestrationRunsForPr,
} from "@/lib/dashboard/data";
import { formatRunDuration, formatTimestamp } from "@/lib/dashboard/format";
import { workflowStageLabel } from "@/lib/dashboard/timeline";
import { StatusBadge, statusLabel } from "@/components/status-badge";
import { WorkflowTimeline } from "@/components/workflow-timeline";
import { CopyButton } from "@/components/copy-button";
import { EmptyState, ErrorNote, Notice } from "@/components/states";

export const dynamic = "force-dynamic";

function MetadataRow({
  label,
  value,
  mono,
  copyValue,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  copyValue?: string | null;
}) {
  return (
    <div className="run-meta-item">
      <div className="run-meta-label">{label}</div>
      <div className={`run-meta-value ${mono ? "mono" : ""}`}>
        <span className="run-meta-value-text">{value}</span>
        {copyValue ? <CopyButton value={copyValue} label={`Copy ${label}`} /> : null}
      </div>
    </div>
  );
}

export default async function WorkflowRunDetailPage({
  params,
}: {
  params: { runId: string };
}) {
  let detail = null;
  let error: string | null = null;
  try {
    detail = getOrchestrationRunDetail(params.runId);
  } catch (loadError) {
    error = loadError instanceof Error ? loadError.message : String(loadError);
  }
  if (error) {
    return <ErrorNote title="Could not load workflow run">{error}</ErrorNote>;
  }
  if (!detail) {
    notFound();
  }

  const { run, canonical, timeline, events, prNumber, prTitle, prState, ciSummary } = detail;
  const orderedEvents = [...events].sort((a, b) =>
    a.createdAt === b.createdAt ? a.id - b.id : a.createdAt < b.createdAt ? -1 : 1
  );

  const totalDuration = formatRunDuration(
    run.startedAt ?? run.createdAt,
    run.completedAt ??
      canonical.pushedAt ??
      (run.status === "running" || canonical.isWaitingForApproval
        ? new Date().toISOString()
        : run.lastTransitionAt)
  );

  const relatedRuns =
    run.prNumber !== null
      ? listOrchestrationRunsForPr(run.prNumber).filter((r) => r.omegaRunId !== run.omegaRunId)
      : [];
  const previousRunDetails = relatedRuns
    .map((r) => getOrchestrationRunDetail(r.omegaRunId))
    .filter((d): d is NonNullable<typeof d> => d !== null);

  const workflowName = run.workflowId ?? "PR Nightwatch";
  const currentStage = workflowStageLabel(canonical.effectiveStage) ?? "—";
  const approvalDecision = canonical.approvalDecision ? (
    <StatusBadge status={canonical.approvalDecision} />
  ) : (
    <span className="muted">Not decided</span>
  );

  const ciBadgeLabel =
    canonical.prCiStatus === "failing" && canonical.prCiFailingCount > 0
      ? `CI Failing (${canonical.prCiFailingCount})`
      : `CI ${statusLabel(canonical.prCiStatus)}`;

  return (
    <div>
      <div className="page-header">
        <div className="row" style={{ marginBottom: 5 }}>
          <Link href="/workflows" className="link-accent small">
            ← Workflows
          </Link>
        </div>
        <h1 className="mono" style={{ fontSize: 16, wordBreak: "break-all" }}>
          {run.omegaRunId}
        </h1>
        <div className="page-subtitle row" style={{ marginTop: 4, flexWrap: "wrap", gap: 8 }}>
          <StatusBadge status={canonical.state} label={canonical.label} />
          {prNumber !== null ? (
            <StatusBadge status={canonical.prCiStatus} label={ciBadgeLabel} />
          ) : null}
          {prState ? (
            <StatusBadge status={prState} label={`PR ${statusLabel(prState)}`} />
          ) : null}
          {prNumber !== null ? (
            <Link href={`/pull-requests/${prNumber}`} className="link-accent">
              PR #{prNumber} {prTitle ? `— ${prTitle}` : ""}
            </Link>
          ) : null}
          {canonical.pushedCommitSha ? (
            <span className="mono small muted">
              Commit {canonical.pushedCommitSha.slice(0, 8)}
              {canonical.pushedAt ? ` · ${formatTimestamp(canonical.pushedAt)}` : ""}
            </span>
          ) : null}
        </div>
      </div>

      {canonical.prCiStatus === "failing" && prNumber !== null ? (
        <div style={{ marginBottom: 14 }}>
          <ErrorNote title={`GitHub PR #${prNumber} CI failing`}>
            GitHub PR #{prNumber} currently has{" "}
            <strong>
              {canonical.prCiFailingCount} failing check
              {canonical.prCiFailingCount === 1 ? "" : "s"}
            </strong>
            {ciSummary && ciSummary.failingChecks.length > 0
              ? ` (${ciSummary.failingChecks.map((c) => c.name).join(", ")})`
              : ""}
            . Internal agent completion does not mean GitHub CI passed.
          </ErrorNote>
        </div>
      ) : null}

      {canonical.state === "fix_pushed" && prState === "open" ? (
        <div style={{ marginBottom: 14 }}>
          <Notice tone="neutral">
            Fix commit was pushed to PR #{prNumber}, and the PR is still{" "}
            <strong>open</strong> (GitHub CI: {statusLabel(canonical.prCiStatus)}).
          </Notice>
        </div>
      ) : null}

      {canonical.isWaitingForApproval ? (
        <div style={{ marginBottom: 14 }}>
          <Notice tone="warning">
            This workflow is paused at the human approval gate. It has{" "}
            <strong>not</strong> completed and no changes have been pushed. Decide
            from the{" "}
            <Link href="/approvals" className="link-accent">
              approval center
            </Link>
            .
          </Notice>
        </div>
      ) : null}

      <div className="two-col workflow-detail-layout">
        <div className="card workflow-detail-pipeline">
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 10, gap: 12 }}>
            <div>
              <div className="kv-key">Pipeline</div>
              <div className="small muted" style={{ marginTop: 2 }}>
                Latest execution for this run
              </div>
            </div>
            <div className="small muted">
              Total duration <span className="mono">{totalDuration}</span>
            </div>
          </div>
          <WorkflowTimeline stages={timeline} />
        </div>

        <div className="stack workflow-detail-side">
          <div className="card run-details-card">
            <div className="run-details-header">
              <div className="kv-key">Run details</div>
              <StatusBadge status={canonical.state} label={canonical.label} />
            </div>

            <div className="run-details-section">
              <div className="run-details-section-title">Overview</div>
              <div className="run-meta-grid">
                <MetadataRow label="Workflow" value={workflowName} mono />
                <MetadataRow label="Current stage" value={currentStage} />
                {prNumber !== null ? (
                  <MetadataRow
                    label="GitHub CI"
                    value={<StatusBadge status={canonical.prCiStatus} label={ciBadgeLabel} />}
                  />
                ) : null}
                {prState ? (
                  <MetadataRow
                    label="PR status"
                    value={<StatusBadge status={prState} label={statusLabel(prState)} />}
                  />
                ) : null}
                <MetadataRow
                  label="Started"
                  value={formatTimestamp(run.startedAt ?? run.createdAt)}
                />
                <MetadataRow label="Last transition" value={formatTimestamp(run.lastTransitionAt)} />
                <MetadataRow label="Attempt" value={String(run.attempt)} mono />
                <MetadataRow
                  label="Reconciliations"
                  value={String(run.reconciliationCount)}
                  mono
                />
              </div>
            </div>

            <div className="run-details-section">
              <div className="run-details-section-title">Approval</div>
              <div className="run-meta-grid">
                <MetadataRow label="Decision" value={approvalDecision} />
                <MetadataRow
                  label="Approval ID"
                  value={run.approvalId ?? <span className="muted">Not recorded</span>}
                  mono
                  copyValue={run.approvalId}
                />
              </div>
            </div>

            {run.lastErrorMessage ? (
              <div className="run-details-section">
                <div className="run-details-section-title">Last error</div>
                <div className="timeline-stage-error" style={{ marginTop: 0 }}>
                  {run.lastErrorCode ? <span className="mono">[{run.lastErrorCode}] </span> : null}
                  {run.lastErrorMessage}
                </div>
              </div>
            ) : null}

            <details className="collapse run-advanced-details">
              <summary>Advanced details</summary>
              <div className="run-advanced-body">
                <div className="run-meta-grid run-meta-grid-single">
                  <MetadataRow
                    label="Workflow run ID"
                    value={run.omegaRunId}
                    mono
                    copyValue={run.omegaRunId}
                  />
                  <MetadataRow
                    label="Internal stage ID"
                    value={run.currentStage ?? <span className="muted">Not recorded</span>}
                    mono
                    copyValue={run.currentStage}
                  />
                  <MetadataRow
                    label="Approval ID (full)"
                    value={run.approvalId ?? <span className="muted">Not recorded</span>}
                    mono
                    copyValue={run.approvalId}
                  />
                  <MetadataRow label="Created" value={formatTimestamp(run.createdAt)} />
                  <MetadataRow label="Completed" value={formatTimestamp(run.completedAt)} />
                  <MetadataRow
                    label="Omega status"
                    value={run.omegaStatus ?? <span className="muted">Not recorded</span>}
                    mono
                  />
                  <MetadataRow
                    label="Run store path"
                    value={run.runStorePath ?? <span className="muted">Not recorded</span>}
                    mono
                    copyValue={run.runStorePath}
                  />
                  <MetadataRow
                    label="Lease owner"
                    value={run.instanceId ?? <span className="muted">Not recorded</span>}
                    mono
                    copyValue={run.instanceId}
                  />
                  <MetadataRow
                    label="Last error code"
                    value={run.lastErrorCode ?? <span className="muted">Not recorded</span>}
                    mono
                  />
                </div>
              </div>
            </details>
          </div>

          {run.resultOmegaRunId || run.resumedFromRunId ? (
            <div className="card">
              <div className="kv-key" style={{ marginBottom: 6 }}>
                Lineage
              </div>
              {run.resumedFromRunId ? (
                <div className="small muted">
                  Resumed from{" "}
                  <Link
                    href={`/workflows/${run.resumedFromRunId}`}
                    className="link-accent mono"
                  >
                    {run.resumedFromRunId}
                  </Link>
                </div>
              ) : null}
              {run.resultOmegaRunId ? (
                <div className="small muted" style={{ marginTop: 3 }}>
                  Continuation run{" "}
                  <Link
                    href={`/workflows/${run.resultOmegaRunId}`}
                    className="link-accent mono"
                  >
                    {run.resultOmegaRunId}
                  </Link>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {prNumber !== null ? (
        <div className="section">
          <div className="section-title">
            Execution history <span className="count">{previousRunDetails.length}</span>
          </div>
          {previousRunDetails.length === 0 ? (
            <EmptyState
              title="No previous executions"
              hint="Earlier workflow executions for this PR will appear here, each with its own pipeline."
            />
          ) : (
            <details className="collapse execution-history">
              <summary>Previous executions for PR #{prNumber}</summary>
              <div className="execution-history-body">
                <p className="execution-history-note">
                  Previous executions are shown separately. Stages, timestamps, and statuses below belong only to their own run.
                </p>
                <div className="stack">
                  {previousRunDetails.map((prev) => {
                    const prevDuration = formatRunDuration(
                      prev.run.startedAt ?? prev.run.createdAt,
                      prev.run.completedAt ??
                        (prev.run.status === "running" || prev.run.status === "waiting_approval"
                          ? new Date().toISOString()
                          : prev.run.lastTransitionAt)
                    );
                    return (
                      <div key={prev.run.omegaRunId} className="card workflow-run-card">
                        <div className="workflow-run-header">
                          <div className="workflow-run-header-left">
                            <div className="workflow-run-title-row">
                              <Link
                                href={`/workflows/${prev.run.omegaRunId}`}
                                className="link-accent mono small"
                              >
                                {prev.run.omegaRunId}
                              </Link>
                              <StatusBadge status={prev.run.status} />
                            </div>
                            <div className="workflow-run-meta">
                              <span>Started {formatTimestamp(prev.run.startedAt ?? prev.run.createdAt)}</span>
                              <span className="meta-sep" aria-hidden="true">·</span>
                              <span>
                                {prev.run.completedAt
                                  ? `Ended ${formatTimestamp(prev.run.completedAt)}`
                                  : prev.run.status === "running"
                                    ? "In progress"
                                    : prev.run.status === "waiting_approval"
                                      ? "Awaiting approval"
                                      : `Last update ${formatTimestamp(prev.run.lastTransitionAt)}`}
                              </span>
                              <span className="meta-sep" aria-hidden="true">·</span>
                              <span className="mono">Total {prevDuration}</span>
                            </div>
                          </div>
                        </div>

                        {prev.run.lastErrorMessage &&
                        (prev.run.status === "failed" ||
                          prev.run.status === "stale" ||
                          prev.run.status === "interrupted") ? (
                          <div className="workflow-run-error">
                            <span className="workflow-run-error-label">Failure</span>
                            <span className="workflow-run-error-msg">
                              {prev.run.lastErrorCode ? `[${prev.run.lastErrorCode}] ` : ""}
                              {prev.run.lastErrorMessage}
                            </span>
                          </div>
                        ) : null}

                        <WorkflowTimeline stages={prev.timeline} compact />
                      </div>
                    );
                  })}
                </div>
              </div>
            </details>
          )}
        </div>
      ) : null}

      <div className="section">
        <div className="section-title">
          Event history <span className="count">{orderedEvents.length}</span>
        </div>
        {orderedEvents.length === 0 ? (
          <EmptyState title="No events recorded for this run" />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Event</th>
                  <th>Stage</th>
                  <th>Transition</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {orderedEvents.map((event) => (
                  <tr key={event.id}>
                    <td className="small muted" title={formatTimestamp(event.createdAt)}>
                      {formatTimestamp(event.createdAt)}
                    </td>
                    <td className="small mono">{event.eventType}</td>
                    <td className="small mono">{event.stage ?? "—"}</td>
                    <td className="small">
                      {event.fromStatus || event.toStatus ? (
                        <span className="muted">
                          {event.fromStatus ?? "—"} → {event.toStatus ?? "—"}
                        </span>
                      ) : (
                        <span className="faint">—</span>
                      )}
                    </td>
                    <td className="small muted" style={{ maxWidth: 380 }}>
                      {event.message ?? "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}