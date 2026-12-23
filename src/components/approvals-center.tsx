"use client";

import { useState } from "react";
import Link from "next/link";
import { formatRelative, formatTimestamp } from "@/lib/dashboard/format";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState } from "@/components/states";
import { IconExternal } from "./icons";
import { button } from "./button";

interface ApprovalItem {
  omegaRunId: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  headBranch: string;
  baseBranch: string;
  investigation: {
    rootCause: string;
    suggestedFixSummary: string;
    confidence: number;
    filesChanged: string[];
  } | null;
  verification: {
    status: string;
    summary: string;
    testResults: {
      passed: number;
      failed: number;
      skipped: number;
      durationMs: number;
    } | null;
  } | null;
  qualityGate: {
    status: string;
    checkName: string | null;
    conclusion: string | null;
    detailsUrl: string | null;
  } | null;
  status: string;
  currentStage: string | null;
  approvalDecision: string | null;
  approvalNote: string | null;
  startedAt: string;
  updatedAt: string;
}

interface ApprovalsCenterProps {
  items: ApprovalItem[];
  onApprove: (runId: string, note: string) => Promise<void>;
  onReject: (runId: string, note: string) => Promise<void>;
}

export function ApprovalsCenter({ items, onApprove, onReject }: ApprovalsCenterProps) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<{ runId: string; action: "approve" | "reject"; note: string } | null>(null);

  const handleAction = async (runId: string, action: "approve" | "reject", note: string) => {
    setPendingAction({ runId, action, note });
    try {
      if (action === "approve") await onApprove(runId, note);
      else await onReject(runId, note);
    } finally {
      setPendingAction(null);
    }
  };

  if (items.length === 0) {
    return (
      <EmptyState
        title="No pending approvals"
        hint="Workflow runs awaiting human approval will appear here."
      />
    );
  }

  return (
    <div>
      <div className="page-header">
        <h1>Approvals</h1>
        <div className="page-subtitle">
          {items.length} workflow run{items.length !== 1 ? "s" : ""} waiting for human decision.
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
        {items.map((item) => (
          <div key={item.omegaRunId} className="card">
            <div className="spread" style={{ marginBottom: 10 }}>
              <div>
                <Link href={`/pull-requests/${item.prNumber}`} className="link-accent">
                  <div className="cell-title">#{item.prNumber} {item.prTitle}</div>
                </Link>
                <div className="row small muted" style={{ marginTop: 2, gap: 12, flexWrap: "wrap" }}>
                  <span className="mono">{item.headBranch} → {item.baseBranch}</span>
                  <span className="mono">{item.headSha.slice(0, 8)}</span>
                  <span>Run: <strong className="mono">{item.omegaRunId}</strong></span>
                  <span>Stage: <code className="small">{item.currentStage ?? "—"}</code></span>
                  <span className="badge accent">Awaiting approval</span>
                </div>
              </div>
              <div className="row small" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="button ghost small"
                  onClick={() => setExpanded(expanded === item.omegaRunId ? null : item.omegaRunId)}
                >
                  {expanded === item.omegaRunId ? "Collapse" : "Expand"}
                </button>
              </div>
            </div>

            {expanded === item.omegaRunId && (
              <div className="stack" style={{ marginTop: 10 }}>
                {item.investigation && (
                  <details className="collapse" open>
                    <summary>Investigation findings</summary>
                    <div style={{ marginTop: 10 }}>
                      <div className="kv-key" style={{ marginBottom: 3 }}>Root cause</div>
                      <p style={{ marginTop: 0, marginBottom: 10 }}>{item.investigation.rootCause}</p>
                      <div className="kv-key" style={{ marginBottom: 3 }}>Suggested fix</div>
                      <p className="muted" style={{ marginBottom: 10 }}>{item.investigation.suggestedFixSummary}</p>
                      <div className="row small" style={{ gap: 16, flexWrap: "wrap" }}>
                        <span>Confidence: <strong>{Math.round(item.investigation.confidence * 100)}%</strong></span>
                        <span>Files: <strong>{item.investigation.filesChanged.length}</strong></span>
                      </div>
                    </div>
                  </details>
                )}

                {item.verification && (
                  <details className="collapse" open>
                    <summary>Verification results</summary>
                    <div style={{ marginTop: 10 }}>
                      <div className="row small" style={{ gap: 16, flexWrap: "wrap", marginBottom: 8 }}>
                        <span>
                          Status: <StatusBadge status={item.verification.status} label={item.verification.status} />
                        </span>
                        {item.verification.testResults && (
                          <>
                            <span>Passed: <strong className="success">{item.verification.testResults.passed}</strong></span>
                            <span>Failed: <strong className="danger">{item.verification.testResults.failed}</strong></span>
                            <span>Skipped: <strong className="muted">{item.verification.testResults.skipped}</strong></span>
                            <span>Duration: <strong className="mono">{Math.round(item.verification.testResults.durationMs / 1000)}s</strong></span>
                          </>
                        )}
                      </div>
                      <div className="kv-key" style={{ marginBottom: 3 }}>Summary</div>
                      <p className="muted" style={{ marginBottom: 10 }}>{item.verification.summary}</p>
                    </div>
                  </details>
                )}

                {item.qualityGate && (
                  <details className="collapse" open>
                    <summary>Quality gate</summary>
                    <div style={{ marginTop: 10 }}>
                      <div className="row small" style={{ gap: 16, flexWrap: "wrap", marginBottom: 8 }}>
                        <span>Check: <strong>{item.qualityGate.checkName}</strong></span>
                        <span>
                          Status: <StatusBadge status={item.qualityGate.status} label={item.qualityGate.status} />
                        </span>
                        <span>Conclusion: <strong>{item.qualityGate.conclusion ?? "—"}</strong></span>
                      </div>
                      {item.qualityGate.detailsUrl && (
                        <a href={item.qualityGate.detailsUrl} target="_blank" rel="noopener noreferrer" className="row small" style={{ gap: 6 }}>
                          <IconExternal width={12} height={12} />
                          View details on SonarQube
                        </a>
                      )}
                    </div>
                  </details>
                )}

                <div style={{ marginTop: 10 }}>
                  <div className="kv-key" style={{ marginBottom: 5 }}>Approval note</div>
                  <textarea
                    id={`note-${item.omegaRunId}`}
                    rows={3}
                    placeholder="Optional: add a note for the team…"
                    style={{
                      width: "100%",
                      marginTop: 3,
                      padding: "8px 12px",
                      fontFamily: "var(--font-sans)",
                      fontSize: "var(--text-sm)",
                      lineHeight: "var(--leading-normal)",
                      color: "var(--text)",
                      background: "var(--bg)",
                      border: "1px solid var(--border)",
                      borderRadius: "var(--radius)",
                      resize: "vertical",
                    }}
                  />
                </div>

                <div className="timeline-stage-error" style={{ marginTop: 10 }}>
                  Approving will commit and push the verified fix to the PR branch. Rejecting stops the workflow.
                </div>

                <div className="row" style={{ marginTop: 14, justifyContent: "flex-end", gap: 8 }}>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={!!pendingAction}
                    onClick={() => {
                      const note = (document.getElementById(`note-${item.omegaRunId}`) as HTMLTextAreaElement)?.value ?? "";
                      handleAction(item.omegaRunId, "reject", note);
                    }}
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    className="button primary"
                    disabled={!!pendingAction}
                    onClick={() => {
                      const note = (document.getElementById(`note-${item.omegaRunId}`) as HTMLTextAreaElement)?.value ?? "";
                      handleAction(item.omegaRunId, "approve", note);
                    }}
                  >
                    {pendingAction?.runId === item.omegaRunId && pendingAction.action === "approve" ? "Approving…" : "Approve & push"}
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}