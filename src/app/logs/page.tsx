import Link from "next/link";
import { getDistinctEventTypes, queryActivityLogs } from "@/lib/dashboard/data";
import { formatTimestamp } from "@/lib/dashboard/format";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState, ErrorNote } from "@/components/states";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Activity Logs",
};

interface SearchParamsShape {
  type?: string;
  pr?: string;
  status?: string;
  from?: string;
  to?: string;
  q?: string;
}

export default async function ActivityLogsPage({
  searchParams,
}: {
  searchParams: SearchParamsShape;
}) {
  const prNumber = searchParams.pr ? Number(searchParams.pr) : undefined;
  const validPr =
    prNumber !== undefined && Number.isSafeInteger(prNumber) && prNumber > 0
      ? prNumber
      : undefined;

  let events: ReturnType<typeof queryActivityLogs> = [];
  let eventTypes: string[] = [];
  let error: string | null = null;
  try {
    events = queryActivityLogs({
      eventType: searchParams.type || undefined,
      prNumber: validPr,
      status: searchParams.status || undefined,
      from: searchParams.from || undefined,
      to: searchParams.to || undefined,
      search: searchParams.q || undefined,
      limit: 100,
    });
    eventTypes = getDistinctEventTypes();
  } catch (loadError) {
    error = loadError instanceof Error ? loadError.message : String(loadError);
  }

  const hasFilters = Boolean(
    searchParams.type ||
      searchParams.pr ||
      searchParams.status ||
      searchParams.from ||
      searchParams.to ||
      searchParams.q
  );

  const buildQuery = (overrides: Record<string, string | undefined>) => {
    const params = new URLSearchParams();
    const merged = {
      type: searchParams.type,
      pr: searchParams.pr,
      status: searchParams.status,
      from: searchParams.from,
      to: searchParams.to,
      q: searchParams.q,
      ...overrides,
    };
    for (const [key, value] of Object.entries(merged)) {
      if (value) params.set(key, value);
    }
    const qs = params.toString();
    return qs ? `/logs?${qs}` : "/logs";
  };

  return (
    <div>
      <div className="page-header">
        <h1>Activity Logs</h1>
        <div className="page-subtitle">
          Searchable feed of workflow, monitoring, and push events from the
          database. Secrets and environment values are never exposed.
        </div>
      </div>

      <form className="filter-bar" method="GET" action="/logs">
        <input
          className="filter-input"
          type="search"
          name="q"
          placeholder="Search description, event, run id…"
          defaultValue={searchParams.q ?? ""}
          style={{ minWidth: 200 }}
        />
        <select className="filter-select" name="type" defaultValue={searchParams.type ?? ""}>
          <option value="">All event types</option>
          {eventTypes.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
        <input
          className="filter-input"
          type="number"
          name="pr"
          placeholder="PR #"
          min={1}
          defaultValue={searchParams.pr ?? ""}
          style={{ width: 80 }}
        />
        <select className="filter-select" name="status" defaultValue={searchParams.status ?? ""}>
          <option value="">Any status</option>
          <option value="running">running</option>
          <option value="waiting_approval">waiting_approval</option>
          <option value="succeeded">succeeded</option>
          <option value="failed">failed</option>
          <option value="interrupted">interrupted</option>
          <option value="stale">stale</option>
          <option value="pushed">pushed</option>
          <option value="completed">completed</option>
          <option value="approved">approved</option>
          <option value="rejected">rejected</option>
        </select>
        <label className="small faint">
          from{" "}
          <input
            className="filter-input"
            type="date"
            name="from"
            defaultValue={searchParams.from ?? ""}
          />
        </label>
        <label className="small faint">
          to{" "}
          <input
            className="filter-input"
            type="date"
            name="to"
            defaultValue={searchParams.to ?? ""}
          />
        </label>
        <button type="submit" className="button small primary">
          Filter
        </button>
        {hasFilters ? (
          <Link href="/logs" className="filter-chip">
            Clear
          </Link>
        ) : null}
      </form>

      {error ? (
        <ErrorNote title="Could not load activity logs">{error}</ErrorNote>
      ) : events.length === 0 ? (
        <EmptyState
          title={hasFilters ? "No events match these filters" : "No activity recorded yet"}
          hint={hasFilters ? "Try broadening the filters." : "Events appear as workflows and monitoring runs execute."}
        />
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Event type</th>
                <th>Source</th>
                <th>PR</th>
                <th>Run ID</th>
                <th>Status</th>
                <th>Description</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <td className="small muted" title={event.timestamp} style={{ whiteSpace: "nowrap" }}>
                    {formatTimestamp(event.timestamp)}
                  </td>
                  <td className="small mono">{event.eventType}</td>
                  <td>
                    <span className="badge neutral">{event.source}</span>
                  </td>
                  <td>
                    {event.prNumber !== null ? (
                      <Link
                        href={buildQuery({ pr: String(event.prNumber) })}
                        className="link-accent"
                      >
                        #{event.prNumber}
                      </Link>
                    ) : (
                      <span className="faint">—</span>
                    )}
                  </td>
                  <td className="mono small truncate" style={{ maxWidth: 200 }}>
                    {event.runId ? (
                      <Link
                        href={`/workflows/${event.runId}`}
                        className="link-accent"
                        title={event.runId}
                      >
                        {event.runId}
                      </Link>
                    ) : (
                      <span className="faint">—</span>
                    )}
                  </td>
                  <td>{event.status ? <StatusBadge status={event.status} /> : "—"}</td>
                  <td className="small muted" style={{ maxWidth: 340 }}>
                    {event.description ?? "—"}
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