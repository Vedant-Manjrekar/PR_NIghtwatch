import Link from "next/link";
import { formatReportDate, formatTimestamp } from "@/lib/format";
import type { PublicReportIndexEntry } from "@/types/report";

export function HistoryList({ reports }: { reports: PublicReportIndexEntry[] }) {
  return (
    <div className="history-list">
      {reports.map((entry) => (
        <Link
          key={entry.id}
          href={`/reports/${entry.id}`}
          className="history-row"
        >
          <div className="history-date">
            <strong>{formatReportDate(entry.reportDate)}</strong>
            <span className="mono muted xs">
              {entry.reportDate} · {entry.timezone}
            </span>
            <span className="muted xs">
              Generated {formatTimestamp(entry.generatedAt)}
            </span>
          </div>

          <div className="history-stat">
            <span className="history-stat-label">PRs monitored</span>
            <span className="history-stat-value">{entry.metrics.prsMonitored}</span>
          </div>

          <div className="history-stat">
            <span className="history-stat-label">Fixes verified</span>
            <span
              className={`history-stat-value${
                entry.metrics.fixesVerified > 0 ? " success" : ""
              }`}
            >
              {entry.metrics.fixesVerified}
            </span>
          </div>

          <div className="history-stat">
            <span className="history-stat-label">Fixes pushed</span>
            <span
              className={`history-stat-value${
                entry.metrics.fixesPushed > 0 ? " success" : ""
              }`}
            >
              {entry.metrics.fixesPushed}
            </span>
          </div>

          <div className="history-stat">
            <span className="history-stat-label">Pending approvals</span>
            <span
              className={`history-stat-value${
                entry.metrics.pendingApprovals > 0 ? " warning" : ""
              }`}
            >
              {entry.metrics.pendingApprovals}
            </span>
          </div>

          <div className="history-stat">
            <span className="history-stat-label">Workflow failures</span>
            <span
              className={`history-stat-value${
                entry.metrics.workflowFailures > 0 ? " danger" : ""
              }`}
            >
              {entry.metrics.workflowFailures}
            </span>
          </div>
        </Link>
      ))}
    </div>
  );
}
