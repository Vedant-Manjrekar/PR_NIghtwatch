import { getRunnerJobStats } from "@/lib/dashboard/data";
import { getSixHourTestSummary } from "@/lib/dashboard/six-hour";
import { formatTimestamp } from "@/lib/dashboard/format";
import { RunnerHealthPanel } from "@/components/runner-health-panel";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState, ErrorNote, Notice } from "@/components/states";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Reliability",
};

export default function ReliabilityPage() {
  let jobStats = null;
  let jobError: string | null = null;
  try {
    jobStats = getRunnerJobStats();
  } catch (error) {
    jobError = error instanceof Error ? error.message : String(error);
  }
  const sixHour = getSixHourTestSummary();

  return (
    <div>
      <div className="page-header">
        <h1>Reliability</h1>
        <div className="page-subtitle">
          Supervised runner health, job queue, recovery events, and the archived
          six-hour reliability test evidence.
        </div>
      </div>

      <div className="section" style={{ marginTop: 0 }}>
        <div className="section-title">Runner</div>
        <RunnerHealthPanel />
      </div>

      <div className="section">
        <div className="section-title">Job queue & retries</div>
        {jobError ? (
          <ErrorNote title="Could not load runner job stats">{jobError}</ErrorNote>
        ) : jobStats && jobStats.total > 0 ? (
          <>
            <div className="metric-grid" style={{ marginBottom: 12 }}>
              <div className="metric-card">
                <div className="metric-label">Total jobs</div>
                <div className="metric-value">{jobStats.total}</div>
              </div>
              {Object.entries(jobStats.byStatus).map(([status, count]) => (
                <div className="metric-card" key={status}>
                  <div className="metric-label">{status}</div>
                  <div className="metric-value">{count}</div>
                </div>
              ))}
              <div className="metric-card">
                <div className="metric-label">Retries (attempts beyond first)</div>
                <div className="metric-value">{jobStats.retries}</div>
              </div>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Job</th>
                    <th>PR</th>
                    <th>Status</th>
                    <th>Outcome</th>
                    <th>Attempts</th>
                    <th>Error</th>
                    <th>Completed</th>
                  </tr>
                </thead>
                <tbody>
                  {jobStats.recentJobs.map((job) => (
                    <tr key={job.id}>
                      <td className="mono small">#{job.id}</td>
                      <td>
                        <a
                          className="link-accent"
                          href={`/pull-requests/${job.prNumber}`}
                        >
                          #{job.prNumber}
                        </a>
                      </td>
                      <td>
                        <StatusBadge status={job.status} />
                      </td>
                      <td className="small">{job.outcome ?? "—"}</td>
                      <td className="small">
                        {job.attempts}/{job.maxAttempts}
                      </td>
                      <td className="small" style={{ maxWidth: 300 }}>
                        {job.lastError ? (
                          <span style={{ color: "var(--danger)" }}>{job.lastError}</span>
                        ) : (
                          <span className="faint">—</span>
                        )}
                      </td>
                      <td className="small muted">
                        {formatTimestamp(job.completedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <EmptyState
            title="No runner jobs recorded"
            hint="Jobs are enqueued by the supervised runner when eligible failing PRs are detected."
          />
        )}
      </div>

      <div className="section">
        <div className="section-title">Restart & recovery events</div>
        {jobStats && jobStats.recoveryEvents.length > 0 ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Event</th>
                  <th>Run</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {jobStats.recoveryEvents.map((event) => (
                  <tr key={event.id}>
                    <td className="small muted">{formatTimestamp(event.timestamp)}</td>
                    <td className="small mono">{event.eventType}</td>
                    <td className="mono small truncate" style={{ maxWidth: 220 }}>
                      {event.runId ?? "—"}
                    </td>
                    <td className="small muted">{event.description ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            title="No restart or recovery events recorded"
            hint="Interrupted, stale, and resumed workflow events will appear here."
          />
        )}
      </div>

      <div className="section">
        <div className="section-title">Six-hour supervised reliability test</div>
        {!sixHour.available || !sixHour.data ? (
          <ErrorNote title="Evidence unavailable">
            {sixHour.error ?? "Could not read artifacts/six-hour-run/execution-summary.json."}
          </ErrorNote>
        ) : (
          <div className="stack">
            <Notice>
              Evidence is read directly from the preserved files under{" "}
              <span className="mono">artifacts/six-hour-run/</span>. The test
              completed successfully, but it was <strong>not</strong> incident-free:
              an unplanned pre-start execution is documented below and counted
              separately.
            </Notice>

            <div className="card">
              <div className="kv-grid">
                <div className="kv-item">
                  <div className="kv-key">Authorization</div>
                  <div className="kv-value small">{sixHour.data.authorization}</div>
                </div>
                <div className="kv-item">
                  <div className="kv-key">Authorized start (UTC)</div>
                  <div className="kv-value small">
                    {formatTimestamp(sixHour.data.startTimestampUtc)}
                  </div>
                </div>
                <div className="kv-item">
                  <div className="kv-key">Planned end (UTC)</div>
                  <div className="kv-value small">
                    {formatTimestamp(sixHour.data.plannedEndTimestampUtc)}
                  </div>
                </div>
                <div className="kv-item">
                  <div className="kv-key">Six hours elapsed (UTC)</div>
                  <div className="kv-value small">
                    {formatTimestamp(sixHour.data.finalization.sixHoursElapsedAtUtc)}
                  </div>
                </div>
                <div className="kv-item">
                  <div className="kv-key">Outcome</div>
                  <div className="kv-value small">{sixHour.data.finalization.outcome}</div>
                </div>
                <div className="kv-item">
                  <div className="kv-key">ALLOW_AUTONOMOUS_PUSH</div>
                  <div className="kv-value">
                    <StatusBadge
                      status={sixHour.data.configuration.allowAutonomousPush === "false" ? "passed" : "failed"}
                      label={sixHour.data.configuration.allowAutonomousPush}
                    />
                  </div>
                </div>
              </div>
            </div>

            <div className="metric-grid">
              <div className="metric-card">
                <div className="metric-label">Health snapshots collected</div>
                <div className="metric-value success">
                  {sixHour.intervalSnapshotCount}/{sixHour.data.configuration.collector.iterations}
                </div>
                <div className="metric-hint">
                  {sixHour.healthSnapshotCount} snapshot files preserved
                </div>
              </div>
              <div className="metric-card">
                <div className="metric-label">Runner poll cycles at shutdown</div>
                <div className="metric-value">
                  {sixHour.data.finalization.runnerShutdownPollCount}
                </div>
              </div>
              <div className="metric-card">
                <div className="metric-label">Controlled restarts</div>
                <div className="metric-value">1</div>
                <div className="metric-hint">graceful SIGTERM, drained</div>
              </div>
              <div className="metric-card">
                <div className="metric-label">Autonomous pushes</div>
                <div className="metric-value success">0</div>
                <div className="metric-hint">PR #4 stopped at human approval</div>
              </div>
            </div>

            <div className="card">
              <div className="kv-key" style={{ marginBottom: 6 }}>
                Verified checkpoints
              </div>
              <ul className="small" style={{ margin: 0, paddingLeft: 16 }}>
                <li>
                  Six-hour completion: runner finalized at{" "}
                  {formatTimestamp(sixHour.data.finalization.runnerShutdownComplete)} with
                  drained shutdown (
                  {sixHour.data.finalization.runnerShutdownDrained ? "yes" : "no"}).
                </li>
                <li style={{ marginTop: 3 }}>
                  Controlled runner restart at ~10:20 UTC: SIGTERM sent{" "}
                  {formatTimestamp(sixHour.data.restart.sigtermSentAtUtc)}, shutdown
                  complete {formatTimestamp(sixHour.data.restart.shutdownComplete)},
                  restarted {formatTimestamp(sixHour.data.restart.postRestartStartedAt)}.
                  No workflow was resumed and no push occurred during restart (
                  <span className="mono">workflowResumedOrPush=
                    {String(sixHour.data.restart.workflowResumedOrPush)}</span>).
                </li>
                <li style={{ marginTop: 3 }}>
                  Graceful shutdown at test end: drain completed, port 3117 closed,
                  collector finished {sixHour.data.configuration.collector.iterations}/
                  {sixHour.data.configuration.collector.iterations} intervals.
                </li>
                <li style={{ marginTop: 3 }}>
                  PR #4 reached the human approval gate and stopped there; no
                  autonomous fix or push was claimed or performed.
                </li>
                <li style={{ marginTop: 3 }}>
                  Original evidence preserved in place:{" "}
                  {sixHour.data.finalization.originalEvidencePreservedInPlace ? "yes" : "no"}.
                </li>
              </ul>
            </div>

            {sixHour.data.preStartUnplannedExecution ? (
              <div className="card">
                <div className="kv-key" style={{ marginBottom: 5 }}>
                  Pre-start incident (documented, outside the test window)
                </div>
                <div className="small muted">
                  {sixHour.data.preStartUnplannedExecution.note}
                </div>
                <div className="faint small mono" style={{ marginTop: 5 }}>
                  {sixHour.data.preStartUnplannedExecution.documentedAt}
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}