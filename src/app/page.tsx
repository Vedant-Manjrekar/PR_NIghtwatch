import Link from "next/link";
import {
  getActivityFeed,
  getLatestCanonicalRunForPrs,
  getOverviewMetrics,
  listPullRequestsForDashboard,
  type ActivityEvent,
} from "@/lib/dashboard/data";
import { formatRelative, formatTimestamp } from "@/lib/dashboard/format";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState, ErrorNote } from "@/components/states";

export const dynamic = "force-dynamic";

export default function OverviewPage() {
  let metrics = null;
  let metricsError: string | null = null;
  try {
    metrics = getOverviewMetrics();
  } catch (error) {
    metricsError = error instanceof Error ? error.message : String(error);
  }

  let prs: ReturnType<typeof listPullRequestsForDashboard> = [];
  try {
    prs = listPullRequestsForDashboard({ state: "open", limit: 200 });
  } catch {
    prs = [];
  }

  let activity: ActivityEvent[] = [];
  try {
    activity = getActivityFeed(12);
  } catch {
    activity = [];
  }

  const pendingApprovals = metrics?.pendingApprovals ?? 0;
  const runStates = getLatestCanonicalRunForPrs(prs.map((pr) => pr.prNumber));

  return (
    <div>
      <div className="page-header">
        <div className="spread" style={{ alignItems: "flex-start" }}>
          <div>
            <h1>Dashboard</h1>
            <div className="page-subtitle">
              {prs.length} open PRs · {metrics?.failingPullRequests ?? 0} failing CI · {pendingApprovals} awaiting approval
            </div>
          </div>
          <Link href="/api/prs/sync" className="button small" style={{ marginTop: 2 }}>
            Sync PRs
          </Link>
        </div>
      </div>

      {pendingApprovals > 0 && (
        <div className="approval-banner">
          <span className="approval-banner-text">
            {pendingApprovals} fix{pendingApprovals !== 1 ? "es" : ""} waiting for approval
          </span>
          <div className="approval-banner-actions">
            <Link href="/approvals" className="button primary small">
              Review approvals
            </Link>
          </div>
        </div>
      )}

      <div className="section">
        <div className="section-title">
          <h2>Pull Requests</h2>
          <span className="count">{prs.length}</span>
        </div>
        {prs.length === 0 ? (
          <EmptyState
            title="No pull requests synced yet"
            hint="Run a sync via POST /api/prs/sync or start the runner to populate data."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>PR</th>
                  <th>Repository</th>
                  <th>Branches</th>
                  <th>Stage</th>
                  <th>CI</th>
                  <th>Time in stage</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {prs.map((pr) => {
                  const runEntry = runStates.get(pr.prNumber);
                  const run = runEntry?.run;
                  const canonical = runEntry?.canonical;
                  return (
                    <tr key={pr.prNumber}>
                      <td>
                        <Link
                          href={`/pull-requests/${pr.prNumber}`}
                          className="cell-title link-accent"
                        >
                          #{pr.prNumber} {pr.title}
                        </Link>
                      </td>
                      <td className="small">
                        {pr.owner}/{pr.repo}
                      </td>
                      <td className="small mono truncate" style={{ maxWidth: 190 }}>
                        {pr.headBranch} → {pr.baseBranch}
                      </td>
                      <td>
                        {canonical ? (
                          <span className="row" style={{ gap: 6 }}>
                            <StatusBadge status={canonical.state} label={canonical.label} />
                            {canonical.effectiveStage ? (
                              <span className="mono small muted">{canonical.effectiveStage}</span>
                            ) : null}
                          </span>
                        ) : (
                          <span className="faint small">—</span>
                        )}
                      </td>
                      <td>
                        <StatusBadge status={pr.ciSummary.overallStatus} />
                      </td>
                      <td className="small mono muted" title={run ? formatTimestamp(run.lastTransitionAt) : undefined}>
                        {run ? formatRelative(run.lastTransitionAt) : "—"}
                      </td>
                      <td className="small muted" title={formatTimestamp(pr.updatedAt)}>
                        {formatRelative(pr.updatedAt)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="section">
        <div className="section-title">Recent activity</div>
        {activity.length === 0 ? (
          <EmptyState title="No recent activity" hint="Activity appears here as agents run and workflows progress." />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Event</th>
                  <th>PR</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {activity.map((event, idx) => (
                  <tr key={idx}>
                    <td className="small mono muted" title={formatTimestamp(event.timestamp)}>
                      {formatRelative(event.timestamp)}
                    </td>
                    <td>
                      <span className="badge neutral">{event.eventType}</span>
                    </td>
                    <td>
                      {event.prNumber ? (
                        <Link href={`/pull-requests/${event.prNumber}`} className="link-accent mono small">
                          #{event.prNumber}
                        </Link>
                      ) : (
                        <span className="faint small">—</span>
                      )}
                    </td>
                    <td className="small muted truncate" style={{ maxWidth: 340 }}>
                      {event.description ?? "—"}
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