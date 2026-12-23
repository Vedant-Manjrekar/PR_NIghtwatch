import Link from "next/link";
import {
  getLatestCanonicalRunForPrs,
  listPullRequestsForDashboard,
} from "@/lib/dashboard/data";
import { formatRelative, formatTimestamp, shortSha } from "@/lib/dashboard/format";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState, ErrorNote } from "@/components/states";

export const dynamic = "force-dynamic";

type PrFilter =
  | "all"
  | "failing"
  | "passing"
  | "investigating"
  | "awaiting-approval"
  | "completed";

const FILTERS: Array<{ id: PrFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "failing", label: "Failing" },
  { id: "passing", label: "Passing" },
  { id: "investigating", label: "Investigating" },
  { id: "awaiting-approval", label: "Awaiting approval" },
  { id: "completed", label: "Completed" },
];

function isPrFilter(value: string | undefined): value is PrFilter {
  return FILTERS.some((filter) => filter.id === value);
}

export default async function PullRequestsPage({
  searchParams,
}: {
  searchParams: { filter?: string };
}) {
  const filter: PrFilter = isPrFilter(searchParams.filter)
    ? searchParams.filter
    : "all";

  let prs: ReturnType<typeof listPullRequestsForDashboard> = [];
  let canonicalByPr = new Map<number, { canonical: { state: string; isWaitingForApproval: boolean } }>();
  let error: string | null = null;
  try {
    prs = listPullRequestsForDashboard({
      state: "open",
      ciStatus:
        filter === "failing" ? "failing" : filter === "passing" ? "passing" : undefined,
      limit: 200,
    });
    canonicalByPr = getLatestCanonicalRunForPrs(prs.map((pr) => pr.prNumber));
    if (filter === "investigating") {
      prs = prs.filter((pr) => pr.taskStatus?.status === "in_progress");
    } else if (filter === "completed") {
      prs = prs.filter((pr) => {
        const state = canonicalByPr.get(pr.prNumber)?.canonical.state;
        return state === "fix_pushed" || state === "completed" || pr.taskStatus?.status === "completed";
      });
    } else if (filter === "awaiting-approval") {
      prs = prs.filter((pr) => canonicalByPr.get(pr.prNumber)?.canonical.isWaitingForApproval === true);
    }
  } catch (loadError) {
    error = loadError instanceof Error ? loadError.message : String(loadError);
  }

  return (
    <div>
      <div className="page-header">
        <div className="spread" style={{ alignItems: "flex-start" }}>
          <div>
            <h1>Pull Requests</h1>
            <div className="page-subtitle">
              Monitored pull requests with CI, investigation, and workflow status.
            </div>
          </div>
        </div>
      </div>

      <div className="filter-bar">
        {FILTERS.map((item) => (
          <Link
            key={item.id}
            href={item.id === "all" ? "/pull-requests" : `/pull-requests?filter=${item.id}`}
            className={`filter-chip${filter === item.id ? " active" : ""}`}
          >
            {item.label}
          </Link>
        ))}
      </div>

      {error ? (
        <ErrorNote title="Could not load pull requests">{error}</ErrorNote>
      ) : prs.length === 0 ? (
        <EmptyState
          title="No pull requests match this filter"
          hint={
            filter === "all"
              ? "Sync PRs via POST /api/prs/sync or start the runner."
              : "Try a different filter."
          }
        />
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>PR</th>
                <th>Repository</th>
                <th>Branches</th>
                <th>Head SHA</th>
                <th>CI</th>
                <th>Investigation</th>
                <th>Workflow</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {prs.map((pr) => {
                const workflowStatus = canonicalByPr.get(pr.prNumber)?.canonical.state;
                return (
                  <tr key={pr.prNumber}>
                    <td>
                      <Link
                        href={`/pull-requests/${pr.prNumber}`}
                        className="cell-title link-accent"
                      >
                        #{pr.prNumber}
                      </Link>
                      <div className="cell-sub truncate" style={{ maxWidth: 260 }}>
                        {pr.title}
                      </div>
                    </td>
                    <td className="small">
                      {pr.owner}/{pr.repo}
                    </td>
                    <td className="small mono truncate" style={{ maxWidth: 190 }}>
                      {pr.headBranch} → {pr.baseBranch}
                    </td>
                    <td className="mono small" title={pr.headSha}>
                      {shortSha(pr.headSha)}
                    </td>
                    <td>
                      <StatusBadge status={pr.ciSummary.overallStatus} />
                    </td>
                    <td>
                      {pr.taskStatus ? (
                        <span title={pr.taskStatus.summary ?? undefined}>
                          <StatusBadge status={pr.taskStatus.status} />
                        </span>
                      ) : (
                        <span className="faint small">—</span>
                      )}
                    </td>
                    <td>
                      {workflowStatus ? (
                        <StatusBadge status={workflowStatus} />
                      ) : (
                        <span className="faint small">—</span>
                      )}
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
  );
}