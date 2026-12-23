import Link from "next/link";
import {
  getPendingApprovalsWithEvidence,
  getApprovalDecisionHistory,
} from "@/lib/dashboard/data";
import { ApprovalsCenterClient } from "@/components/approvals-center-client";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState } from "@/components/states";
import { formatTimestamp, shortSha } from "@/lib/dashboard/format";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Approvals",
};

export default async function ApprovalsPage() {
  const items = await getPendingApprovalsWithEvidence();
  const decisions = getApprovalDecisionHistory(25);

  return (
    <div>
      <div className="page-header">
        <h1>Approvals</h1>
        <div className="page-subtitle">
          {items.length} workflow run{items.length !== 1 ? "s" : ""} waiting for human decision.
          Nothing is pushed until you approve it here.
        </div>
      </div>
      <div className="section">
        <div className="section-title">Pending Approvals</div>
        <div className="small muted" style={{ marginBottom: 10 }}>
          Only genuinely unresolved human decisions.
        </div>
        <ApprovalsCenterClient items={items} />
      </div>

      <div className="section">
        <div className="section-title">Recent Decisions</div>
        <div className="small muted" style={{ marginBottom: 10 }}>
          Previously approved or rejected decisions. Full audit history is preserved.
        </div>
        {decisions.length === 0 ? (
          <EmptyState
            title="No approval decisions recorded yet"
            hint="Decisions appear here once a human approves or rejects a workflow at the approval gate."
          />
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
                  <th>SonarQube</th>
                  <th>Push outcome</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {decisions.map((item) => (
                  <tr key={item.approval.id}>
                    <td>
                      <StatusBadge status={item.approval.decision} />
                    </td>
                    <td className="cell-title">
                      <Link
                        href={`/pull-requests/${item.approval.prNumber}`}
                        className="link-accent"
                      >
                        #{item.approval.prNumber} {item.prTitle ?? ""}
                      </Link>
                      <div className="faint small mono">{item.approval.omegaRunId}</div>
                    </td>
                    <td className="small">{formatTimestamp(item.approval.decidedAt)}</td>
                    <td className="small">{item.approval.approvedBy ?? "—"}</td>
                    <td className="small">
                      {item.verification ? (
                        <StatusBadge status={item.verification.overallStatus} />
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="small">
                      {item.qualityGate ? (
                        <StatusBadge
                          status={item.qualityGate.passed ? "passed" : "failed"}
                          label={item.qualityGate.conclusion ?? item.qualityGate.status}
                        />
                      ) : (
                        <span className="muted">—</span>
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
                    <td className="small muted">{item.approval.reason ?? "—"}</td>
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