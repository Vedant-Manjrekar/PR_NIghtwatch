"use client";

import { useState } from "react";
import { formatRelative, formatTimestamp, shortSha } from "@/lib/dashboard/format";
import type { EnrichedApprovalItem } from "@/lib/dashboard/approval-evidence";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState } from "@/components/states";
import { IconExternal } from "./icons";
import { ApprovalDecisionButtons, type DecisionResult } from "./approval-decision-client";

import {
  createInitialExpandedState,
  isRunExpanded,
  toggleRunExpanded,
  type ExpandedRunMap,
} from "@/lib/dashboard/approval-card-state";

function gateLabel(status: string, kind: "investigation" | "gate"): string {
  if (kind === "investigation") {
    return status === "passed" ? "Recorded" : "Unavailable";
  }
  if (status === "passed") return "Passed";
  if (status === "failed") return "Failed";
  if (status === "pending") return "Pending";
  return "Unavailable";
}

export type ApprovalItem = EnrichedApprovalItem;

export function ApprovalsCenterClient({ items }: { items: ApprovalItem[] }) {
  const [expandedByRun, setExpandedByRun] = useState<ExpandedRunMap>(createInitialExpandedState);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [feedbackByRun, setFeedbackByRun] = useState<Record<string, DecisionResult>>({});

  if (items.length === 0) {
    return (
      <EmptyState
        title="No pending approvals"
        hint="Workflow runs genuinely awaiting human decision at push_approval will appear here."
      />
    );
  }

  const toggleExpanded = (omegaRunId: string) => {
    setExpandedByRun((prev) => toggleRunExpanded(prev, omegaRunId));
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      {items.map((item) => {
        const isExpanded = isRunExpanded(expandedByRun, item.omegaRunId);
        const feedback = feedbackByRun[item.omegaRunId];
        const verificationBadgeStatus = item.verification?.status ?? "unavailable";
        const qualityGateBadgeStatus = item.qualityGate?.status ?? "unavailable";
        const investigationBadgeStatus = item.investigation ? "passed" : "unavailable";

        return (
          <div
            key={item.omegaRunId}
            className="card"
            data-testid={`approval-card-${item.omegaRunId}`}
          >
            {/* Default Collapsed Header */}
            <div className="spread" style={{ alignItems: "flex-start", gap: 12 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                {item.prAssociationMissing ? (
                  <div className="cell-title" style={{ color: "var(--danger)" }}>
                    {item.prAssociationWarning ?? "PR not linked to this run"}
                  </div>
                ) : (
                  <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <a href={`/pull-requests/${item.prNumber}`} className="link-accent">
                      <span className="cell-title">
                        #{item.prNumber} {item.prTitle ?? "Untitled PR"}
                      </span>
                    </a>
                    {item.prState ? <StatusBadge status={item.prState} /> : null}
                    {item.prUrl ? (
                      <a
                        href={item.prUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="row small link-accent"
                        style={{ gap: 4 }}
                      >
                        <IconExternal width={12} height={12} />
                        GitHub
                      </a>
                    ) : null}
                  </div>
                )}

                <div className="row small muted" style={{ marginTop: 4, gap: 12, flexWrap: "wrap" }}>
                  <span>
                    Repo: <strong>{item.repository ?? "Unavailable"}</strong>
                  </span>
                  <span>
                    Branch:{" "}
                    <span className="mono">
                      {item.headBranch && item.baseBranch
                        ? `${item.headBranch} → ${item.baseBranch}`
                        : "Unavailable"}
                    </span>
                  </span>
                  <span>
                    Status: <StatusBadge status={item.canonicalState} />
                  </span>
                  <span>
                    Stage: <code className="small">{item.currentStage ?? "—"}</code>
                  </span>
                  <span>
                    Waiting:{" "}
                    <strong title={item.waitingSince ? formatTimestamp(item.waitingSince) : undefined}>
                      {item.waitingSince ? formatRelative(item.waitingSince) : "Unknown"}
                    </strong>
                  </span>
                </div>

                {/* Compact Technical Status Summary */}
                <div className="row small" style={{ marginTop: 8, gap: 8, flexWrap: "wrap" }}>
                  <span className="row" style={{ gap: 4 }}>
                    <span className="muted">Investigation:</span>
                    <StatusBadge
                      status={investigationBadgeStatus}
                      label={gateLabel(investigationBadgeStatus, "investigation")}
                    />
                  </span>
                  <span className="row" style={{ gap: 4 }}>
                    <span className="muted">Verification:</span>
                    <StatusBadge
                      status={verificationBadgeStatus}
                      label={gateLabel(verificationBadgeStatus, "gate")}
                    />
                  </span>
                  <span className="row" style={{ gap: 4 }}>
                    <span className="muted">SonarQube:</span>
                    <StatusBadge
                      status={qualityGateBadgeStatus}
                      label={gateLabel(qualityGateBadgeStatus, "gate")}
                    />
                  </span>
                </div>
              </div>

              <button
                type="button"
                className="button ghost small"
                aria-expanded={isExpanded}
                onClick={() => toggleExpanded(item.omegaRunId)}
                style={{ flexShrink: 0 }}
              >
                {isExpanded ? "Hide Technical Details" : "Expand Technical Details"}
              </button>
            </div>

            {/* Expandable Technical Details */}
            {isExpanded ? (
              <div
                className="stack"
                data-testid={`technical-details-${item.omegaRunId}`}
                style={{
                  marginTop: 12,
                  paddingTop: 12,
                  borderTop: "1px solid var(--border)",
                  gap: 12,
                }}
              >
                <div className="row small muted" style={{ gap: 16, flexWrap: "wrap" }}>
                  <span>
                    Run ID: <code className="mono">{item.omegaRunId}</code>
                  </span>
                  <span>
                    PR Head SHA:{" "}
                    <code className="mono">{item.headSha ? shortSha(item.headSha) : "Unavailable"}</code>
                  </span>
                  <span>
                    Verified SHA:{" "}
                    <code className="mono">
                      {item.verifiedHeadSha ? shortSha(item.verifiedHeadSha) : "Unavailable"}
                    </code>
                  </span>
                  <span>
                    Workspace:{" "}
                    <code className="mono">{item.workspaceId ?? "Unavailable"}</code>
                    {item.workspaceId && !item.workspaceExists ? (
                      <span className="danger"> (missing on disk)</span>
                    ) : null}
                  </span>
                </div>

                {/* Investigation Findings & Root Cause */}
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: "var(--radius)",
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <div className="row small" style={{ gap: 8, marginBottom: 6 }}>
                    <strong>Investigation findings</strong>
                    <StatusBadge
                      status={investigationBadgeStatus}
                      label={gateLabel(investigationBadgeStatus, "investigation")}
                    />
                  </div>
                  {item.investigation ? (
                    <div className="small">
                      {item.investigation.identifiedFailure ? (
                        <div style={{ marginBottom: 4 }}>
                          <span className="muted">Failure:</span>{" "}
                          <strong>{item.investigation.identifiedFailure}</strong>
                        </div>
                      ) : null}
                      <div style={{ marginBottom: 4 }}>
                        <span className="muted">Root cause:</span> {item.investigation.rootCause}
                      </div>
                      <div className="muted" style={{ marginBottom: 6 }}>
                        <span>Suggested fix:</span>{" "}
                        {item.investigation.suggestedFixSummary || "No summary recorded."}
                      </div>
                      <div className="row muted" style={{ gap: 14, flexWrap: "wrap" }}>
                        <span>Confidence: <strong>{item.investigation.confidence ?? "not recorded"}</strong></span>
                        <span>Files: <strong>{item.investigation.filesChanged.length}</strong></span>
                        {item.investigation.provider ? (
                          <span>Provider: <strong>{item.investigation.provider}</strong></span>
                        ) : null}
                      </div>
                      {item.investigation.findings.length > 0 ? (
                        <ul className="muted" style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                          {item.investigation.findings.map((f, idx) => (
                            <li key={`${f.title}-${idx}`} style={{ marginBottom: 3 }}>
                              <strong>{f.title}</strong>
                              {f.file ? (
                                <> (<code className="mono">{f.file}{f.line ? `:${f.line}` : ""}</code>)</>
                              ) : null}
                              {f.suggestedFix ? <> — {f.suggestedFix}</> : null}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ) : (
                    <div className="small muted">No investigation recorded for this workflow run.</div>
                  )}
                </div>

                {/* Verification Test Results & Lint Status */}
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: "var(--radius)",
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <div className="row small" style={{ gap: 8, marginBottom: 6 }}>
                    <strong>Verification results</strong>
                    <StatusBadge
                      status={verificationBadgeStatus}
                      label={gateLabel(verificationBadgeStatus, "gate")}
                    />
                  </div>
                  {item.verification ? (
                    <div className="small">
                      <div className="row" style={{ gap: 14, flexWrap: "wrap", marginBottom: 6 }}>
                        <span>
                          Tests:{" "}
                          <StatusBadge
                            status={item.verification.testStatus ?? "unavailable"}
                            label={item.verification.testStatus ?? "Unavailable"}
                          />
                        </span>
                        {item.verification.testResults ? (
                          <>
                            <span>Passed: <strong className="success">{item.verification.testResults.passed}</strong></span>
                            <span>Failed: <strong className="danger">{item.verification.testResults.failed}</strong></span>
                            {item.verification.testResults.total !== null ? (
                              <span>Total: <strong>{item.verification.testResults.total}</strong></span>
                            ) : null}
                            <span>Duration: <strong className="mono">{Math.round(item.verification.testResults.durationMs / 1000)}s</strong></span>
                          </>
                        ) : null}
                        <span>
                          Lint:{" "}
                          <StatusBadge
                            status={item.verification.lintStatus ?? "unavailable"}
                            label={item.verification.lintStatus ?? "Unavailable"}
                          />
                        </span>
                      </div>
                      {item.verification.modifiedFiles.length > 0 ? (
                        <div className="muted" style={{ marginBottom: 4 }}>
                          Modified files:{" "}
                          <span className="mono">{item.verification.modifiedFiles.join(", ")}</span>
                        </div>
                      ) : null}
                      {item.verification.diffSummary ? (
                        <div className="muted">{item.verification.diffSummary}</div>
                      ) : null}
                    </div>
                  ) : (
                    <div className="small muted">No verification recorded for this workspace.</div>
                  )}
                </div>

                {/* SonarQube Evaluation & Quality Gate */}
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: "var(--radius)",
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <div className="row small" style={{ gap: 8, marginBottom: 6 }}>
                    <strong>SonarQube quality gate</strong>
                    <StatusBadge
                      status={qualityGateBadgeStatus}
                      label={gateLabel(qualityGateBadgeStatus, "gate")}
                    />
                  </div>
                  {item.qualityGate ? (
                    <div className="small">
                      <div className="row" style={{ gap: 14, flexWrap: "wrap", marginBottom: 4 }}>
                        <span>Check: <strong>{item.qualityGate.checkName ?? "SonarQube"}</strong></span>
                        <span>Conclusion: <strong>{item.qualityGate.conclusion ?? "—"}</strong></span>
                        <span>
                          Evaluated SHA:{" "}
                          <code className="mono">
                            {item.qualityGate.evaluatedHeadSha
                              ? shortSha(item.qualityGate.evaluatedHeadSha)
                              : "Unavailable"}
                          </code>
                        </span>
                        {item.qualityGate.evaluatedAt ? (
                          <span>Evaluated: <strong>{formatTimestamp(item.qualityGate.evaluatedAt)}</strong></span>
                        ) : null}
                      </div>
                      {item.qualityGate.reason ? (
                        <div className="muted" style={{ marginBottom: 4 }}>{item.qualityGate.reason}</div>
                      ) : null}
                      {item.qualityGate.detailsUrl ? (
                        <a
                          href={item.qualityGate.detailsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="row link-accent"
                          style={{ gap: 6 }}
                        >
                          <IconExternal width={12} height={12} />
                          View details on SonarQube
                        </a>
                      ) : null}
                    </div>
                  ) : (
                    <div className="small muted">
                      No quality gate evaluation recorded for the verified commit.
                    </div>
                  )}
                </div>

                {/* Approval Block Reasons */}
                {item.approvalBlockedReasons.length > 0 ? (
                  <div className="timeline-stage-error" role="alert">
                    <strong>Approval blocked:</strong>
                    <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                      {item.approvalBlockedReasons.map((reason, idx) => (
                        <li key={idx}>{reason}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Approval Actions */}
            <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10, marginTop: 12 }}>
              {feedback ? (
                feedback.ok ? (
                  <div className="notice" style={{ marginBottom: 10 }} role="status">
                    {feedback.message}
                  </div>
                ) : (
                  <div className="timeline-stage-error" style={{ marginBottom: 10 }} role="alert">
                    {feedback.message}
                  </div>
                )
              ) : null}

              <div className="stack" style={{ gap: 8 }}>
                <input
                  id={`note-${item.omegaRunId}`}
                  type="text"
                  aria-label="Optional approval note"
                  value={notes[item.omegaRunId] ?? ""}
                  onChange={(e) =>
                    setNotes((prev) => ({ ...prev, [item.omegaRunId]: e.target.value }))
                  }
                  placeholder="Optional approval or rejection note…"
                  style={{
                    width: "100%",
                    padding: "6px 10px",
                    fontFamily: "var(--font-sans)",
                    fontSize: "var(--text-sm)",
                    color: "var(--text)",
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius)",
                  }}
                />
                <div className="spread" style={{ alignItems: "center", flexWrap: "wrap", gap: 10 }}>
                  <span className="small muted">
                    {item.canApprove
                      ? "Approving commits and pushes the verified fix."
                      : item.actionBlockedReason ?? "Approve & Push disabled until safety checks pass."}
                  </span>
                  <ApprovalDecisionButtons
                    runId={item.omegaRunId}
                    reason={notes[item.omegaRunId] ?? ""}
                    approveDisabled={!item.canApprove}
                    rejectDisabled={!item.canReject}
                    approveBlockedReason={item.actionBlockedReason}
                    onResult={(result) =>
                      setFeedbackByRun((prev) => ({ ...prev, [item.omegaRunId]: result }))
                    }
                  />
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
