import Link from "next/link";
import type { NightlyReportRecord } from "@/db/repositories/nightly-reports";
import { buildReportHistoryEntry } from "@/lib/reports/presentation";

/** Compact, responsive list of persisted nightly reports (no wide table). */
export function NightlyReportHistory({
  reports,
}: {
  reports: NightlyReportRecord[];
}) {
  const entries = reports.map(buildReportHistoryEntry);

  return (
    <div className="nightly-history-list">
      {entries.map((entry) => (
        <Link
          key={entry.id}
          href={`/reports/${entry.id}`}
          className="nightly-history-row"
        >
          <div className="nightly-history-date">
            <strong>{entry.reportDateLabel}</strong>
            <span className="mono faint xs">{entry.reportDate}</span>
          </div>
          <div className="nightly-history-stat">
            <span className="nightly-history-stat-label">Fixes pushed</span>
            <span
              className={`nightly-history-stat-value${
                entry.fixesPushed > 0 ? " success" : ""
              }`}
            >
              {entry.fixesPushed}
            </span>
          </div>
          <div className="nightly-history-stat">
            <span className="nightly-history-stat-label">Fixes verified</span>
            <span
              className={`nightly-history-stat-value${
                entry.fixesVerified > 0 ? " success" : ""
              }`}
            >
              {entry.fixesVerified}
            </span>
          </div>
          <div className="nightly-history-stat">
            <span className="nightly-history-stat-label">
              Items awaiting approval
            </span>
            <span
              className={`nightly-history-stat-value${
                entry.itemsAwaitingApproval > 0 ? " warning" : ""
              }`}
            >
              {entry.itemsAwaitingApproval}
            </span>
          </div>
          <div className="nightly-history-stat">
            <span className="nightly-history-stat-label">Workflow failures</span>
            <span
              className={`nightly-history-stat-value${
                entry.workflowFailures > 0 ? " danger" : ""
              }`}
            >
              {entry.workflowFailures}
            </span>
          </div>
        </Link>
      ))}
    </div>
  );
}
