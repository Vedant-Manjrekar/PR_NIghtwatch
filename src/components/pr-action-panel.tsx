"use client";

import { useState } from "react";
import { ApprovalDecisionButtons, type DecisionResult } from "./approval-decision-client";
import { StatusBadge, statusLabel } from "./status-badge";

interface ContextItem {
  label: string;
  status: string;
  /** Only pass a label derived from an actual recorded conclusion. */
  badgeLabel?: string;
}

export function PrActionPanel({
  kind,
  headline,
  explanation,
  prStatus,
  workflowStatus,
  contextItems,
  pendingRunId,
}: {
  kind: string;
  headline: string;
  explanation: string;
  prStatus: string;
  workflowStatus: string | null;
  /** Only actual recorded results. */
  contextItems: ContextItem[];
  /** Non-null only when human approval is available for this PR. */
  pendingRunId: string | null;
}) {
  const [feedback, setFeedback] = useState<DecisionResult | null>(null);

  return (
    <div className={`card pr-action-panel pr-action-${kind}`} role="region" aria-label="Pull request status and actions">
      <div className="spread" style={{ alignItems: "flex-start", gap: 16 }}>
        <div style={{ minWidth: 0 }}>
          <div className="row" style={{ gap: 10 }}>
            <h2 style={{ margin: 0 }}>{headline}</h2>
            <StatusBadge status={prStatus} label={statusLabel(prStatus)} />
            {workflowStatus ? <StatusBadge status={workflowStatus} /> : null}
          </div>
          <div className="row small" style={{ gap: 16, marginTop: 10 }}>
            {contextItems.map((item) => (
              <span key={item.label} className="row" style={{ gap: 6 }}>
                <span className="muted">{item.label}:</span>
                <StatusBadge status={item.status} label={item.badgeLabel ?? statusLabel(item.status)} />
              </span>
            ))}
          </div>
          <p className="small muted" style={{ margin: "10px 0 0", maxWidth: "85ch" }}>
            {explanation}
          </p>
        </div>

        {pendingRunId ? (
          <ApprovalDecisionButtons
            runId={pendingRunId}
            onResult={setFeedback}
          />
        ) : null}
      </div>

      {feedback ? (
        feedback.ok ? (
          <div className="notice" role="status" style={{ marginTop: 12 }}>
            {feedback.message}
          </div>
        ) : (
          <div className="timeline-stage-error" role="alert" style={{ marginTop: 12 }}>
            {feedback.message}
          </div>
        )
      ) : null}
    </div>
  );
}
