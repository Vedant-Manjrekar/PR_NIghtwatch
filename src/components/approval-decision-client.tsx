"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { createSingleFlight } from "@/lib/dashboard/single-flight";

export interface DecisionResult {
  ok: boolean;
  message: string;
}

interface DecisionResponse {
  error?: { code?: string; message?: string };
}

/**
 * Submits a human approval decision through the existing POST /api/approvals
 * route. The route delegates to resumePrNightwatchWorkflow(), which enforces
 * approval binding, verification and SonarQube evidence, and remote-head checks.
 * This client adds no approval or push logic.
 */
export async function submitDecision(
  runId: string,
  decision: "approved" | "rejected",
  reason: string
): Promise<DecisionResult> {
  let response: Response;
  try {
    response = await fetch("/api/approvals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId, decision, reason: reason || undefined }),
    });
  } catch {
    return { ok: false, message: "Network error: could not reach /api/approvals." };
  }

  let body: DecisionResponse;
  try {
    body = (await response.json()) as DecisionResponse;
  } catch {
    body = {};
  }

  if (!response.ok) {
    return {
      ok: false,
      message: body.error?.message ?? `Request failed with HTTP ${response.status}.`,
    };
  }
  return {
    ok: true,
    message:
      decision === "approved"
        ? "Approval recorded. Running the approval and push workflow…"
        : "Rejection recorded. Stopping the workflow…",
  };
}

/**
 * Always-visible primary approval actions. Approving pushes code, so it requires
 * an explicit confirmation step; rejecting only stops the workflow.
 */
export function ApprovalDecisionButtons({
  runId,
  reason = "",
  disabled = false,
  approveDisabled = false,
  rejectDisabled = false,
  approveBlockedReason,
  onResult,
}: {
  runId: string;
  reason?: string;
  disabled?: boolean;
  approveDisabled?: boolean;
  rejectDisabled?: boolean;
  approveBlockedReason?: string | null;
  onResult?: (result: DecisionResult) => void;
}) {
  const router = useRouter();
  const [pendingDecision, setPendingDecision] = useState<"approved" | "rejected" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Guard against duplicate submissions before React re-renders disabled buttons.
  const flight = useRef(createSingleFlight());
  const submitting = pendingDecision !== null;
  const isApproveDisabled = disabled || approveDisabled || submitting;
  const isRejectDisabled = disabled || rejectDisabled || submitting;

  const runDecision = async (decision: "approved" | "rejected") => {
    if (decision === "approved" && isApproveDisabled) return;
    if (decision === "rejected" && isRejectDisabled) return;
    await flight.current.run(async () => {
      setPendingDecision(decision);
      setConfirmOpen(false);

      const result = await submitDecision(runId, decision, reason);
      setPendingDecision(null);
      onResult?.(result);
      if (result.ok) router.refresh();
    });
  };

  return (
    <div className="approval-decision">
      <div className="row approval-decision-actions" style={{ gap: 10 }}>
        <button
          type="button"
          className="button primary approval-decision-primary"
          disabled={isApproveDisabled}
          title={approveBlockedReason ?? undefined}
          onClick={() => setConfirmOpen(true)}
        >
          {pendingDecision === "approved" ? (
            <>
              <span className="spinner" aria-hidden="true" />
              Approving…
            </>
          ) : (
            "Approve & Push"
          )}
        </button>
        <button
          type="button"
          className="button secondary"
          disabled={isRejectDisabled}
          onClick={() => void runDecision("rejected")}
        >
          {pendingDecision === "rejected" ? (
            <>
              <span className="spinner" aria-hidden="true" />
              Rejecting…
            </>
          ) : (
            "Reject"
          )}
        </button>
      </div>

      {confirmOpen ? (
        <div
          className="confirm-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="Approve and push fix?"
          onClick={() => setConfirmOpen(false)}
        >
          <div className="confirm-dialog-content" onClick={(e) => e.stopPropagation()}>
            <div className="confirm-dialog-title">Approve and push fix?</div>
            <div className="confirm-dialog-message">
              This will commit and push the verified fix to the PR branch. This action cannot be
              undone from the dashboard.
            </div>
            <div className="confirm-dialog-actions">
              <button
                type="button"
                className="button secondary"
                disabled={submitting}
                onClick={() => setConfirmOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button primary"
                disabled={submitting}
                onClick={() => void runDecision("approved")}
              >
                Yes, approve &amp; push
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
