import Link from "next/link";
import { listOrchestrationRuns } from "@/lib/dashboard/data";
import type { OrchestrationRunStatus } from "@/db/repositories/orchestration-runs";
import { formatRelative, formatTimestamp } from "@/lib/dashboard/format";
import { workflowStageLabel } from "@/lib/dashboard/timeline";
import { StatusBadge, statusLabel } from "@/components/status-badge";
import { EmptyState, ErrorNote } from "@/components/states";

export const dynamic = "force-dynamic";

const STATUSES: Array<{ id: OrchestrationRunStatus | "all"; label: string }> = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "waiting_approval", label: "Waiting for approval" },
  { id: "succeeded", label: "Succeeded" },
  { id: "failed", label: "Failed" },
  { id: "interrupted", label: "Interrupted" },
  { id: "stale", label: "Stale" },
  { id: "queued", label: "Queued" },
];

function isStatus(value: string | undefined): value is OrchestrationRunStatus {
  return STATUSES.some((item) => item.id === value);
}

export default async function WorkflowRunsPage({
  searchParams,
}: {
  searchParams: { status?: string };
}) {
  const statusFilter = isStatus(searchParams.status) ? searchParams.status : undefined;

  let runs: ReturnType<typeof listOrchestrationRuns> = [];
  let error: string | null = null;
  try {
    runs = listOrchestrationRuns({ status: statusFilter, limit: 100 });
  } catch (loadError) {
    error = loadError instanceof Error ? loadError.message : String(loadError);
  }

  return (
    <div>
      <div className="page-header">
        <h1>Workflows</h1>
        <div className="page-subtitle">
          Orchestration runs: monitor → investigate → fix → verify → gate → approval → push.
        </div>
      </div>

      <div className="filter-bar">
        {STATUSES.map((item) => (
          <Link
            key={item.id}
            href={item.id === "all" ? "/workflows" : `/workflows?status=${item.id}`}
            className={`filter-chip${(statusFilter ?? "all") === item.id ? " active" : ""}`}
          >
            {item.label}
          </Link>
        ))}
      </div>

      {error ? (
        <ErrorNote title="Could not load workflow runs">{error}</ErrorNote>
      ) : runs.length === 0 ? (
        <EmptyState
          title="No workflow runs found"
          hint="Start the runner (npm run runner) or trigger a run with npm run omega:run."
        />
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Run</th>
                <th>PR</th>
                <th>Workflow</th>
                <th>PR CI</th>
                <th>Current stage</th>
                <th>Approval</th>
                <th>Started</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.omegaRunId}>
                  <td>
                    <Link
                      href={`/workflows/${run.omegaRunId}`}
                      className="link-accent mono small"
                    >
                      {run.omegaRunId}
                    </Link>
                  </td>
                  <td>
                    {run.prNumber !== null ? (
                      <Link
                        href={`/pull-requests/${run.prNumber}`}
                        className="link-accent"
                      >
                        #{run.prNumber}
                      </Link>
                    ) : (
                      <span className="faint">—</span>
                    )}
                    {run.prTitle ? (
                      <div className="cell-sub truncate" style={{ maxWidth: 220 }}>
                        {run.prTitle}
                      </div>
                    ) : null}
                  </td>
                  <td>
                    <StatusBadge status={run.canonical.state} label={run.canonical.label} />
                  </td>
                  <td>
                    {run.prNumber !== null ? (
                      <span className="row" style={{ gap: 6 }}>
                        <StatusBadge
                          status={run.canonical.prCiStatus}
                          label={
                            run.canonical.prCiStatus === "failing" && run.canonical.prCiFailingCount > 0
                              ? `Failing (${run.canonical.prCiFailingCount})`
                              : statusLabel(run.canonical.prCiStatus)
                          }
                        />
                        {run.prState ? (
                          <span className="small muted">{statusLabel(run.prState)}</span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="faint small">—</span>
                    )}
                  </td>
                  <td className="small">
                    {workflowStageLabel(run.canonical.effectiveStage) ??
                      run.canonical.effectiveStage ??
                      "—"}
                  </td>
                  <td>
                    {run.canonical.approvalDecision ? (
                      <StatusBadge status={run.canonical.approvalDecision} />
                    ) : run.canonical.isWaitingForApproval ? (
                      <StatusBadge status="awaiting_approval" />
                    ) : (
                      <span className="faint small">—</span>
                    )}
                  </td>
                  <td className="small muted" title={formatTimestamp(run.startedAt)}>
                    {formatRelative(run.startedAt)}
                  </td>
                  <td className="small muted" title={formatTimestamp(run.updatedAt)}>
                    {formatRelative(run.updatedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}