import type { OrchestrationRunStatus } from "@/db/repositories/orchestration-runs";

export type PrActionStateKind =
  | "no_run"
  | "running"
  | "awaiting_approval"
  | "approved"
  | "pushed"
  | "push_failed"
  | "rejected"
  | "blocked_verification"
  | "blocked_quality_gate"
  | "no_proposed_fix"
  | "failed"
  | "completed"
  | "inactive";

export interface PrActionStateInput {
  runStatus: OrchestrationRunStatus | null;
  currentStage: string | null;
  approvalDecision: "approved" | "rejected" | null;
  /** Only actual recorded results; null when nothing was recorded. */
  verificationStatus: string | null;
  /** Only actual recorded results; null when nothing was recorded. */
  qualityGateStatus: string | null;
  qualityGatePassed: boolean | null;
  hasProposedFix: boolean;
  pushStatus: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
}

export interface PrActionState {
  kind: PrActionStateKind;
  canApprove: boolean;
  headline: string;
  explanation: string;
}

function verificationBlockedExplanation(input: PrActionStateInput): string {
  const recorded = input.verificationStatus
    ? `Recorded verification result: ${input.verificationStatus}.`
    : "No verification result is recorded.";
  return `Approval is unavailable because verification has not passed. ${recorded} Approval and push require a passed verification result.`;
}

function qualityGateBlockedExplanation(input: PrActionStateInput): string {
  const recorded = input.qualityGateStatus
    ? `Recorded SonarQube quality gate result: ${input.qualityGateStatus}.`
    : "No SonarQube quality gate result is recorded.";
  return `Approval is unavailable because the SonarQube quality gate has not passed. ${recorded} Approval and push require a passed quality gate.`;
}

/**
 * Derives the single visible action state for a PR from recorded data only.
 * Approval is offered exclusively for a waiting_approval run whose recorded
 * verification, SonarQube quality gate, and proposed fix all exist and pass.
 */
export function derivePrActionState(input: PrActionStateInput): PrActionState {
  if (!input.runStatus) {
    return {
      kind: "no_run",
      canApprove: false,
      headline: "No workflow run",
      explanation:
        "No workflow has run for this PR yet. Nothing is pushed without explicit human approval.",
    };
  }

  if (input.runStatus === "queued" || input.runStatus === "running") {
    const stage = input.currentStage ? ` (current stage: ${input.currentStage})` : "";
    return {
      kind: "running",
      canApprove: false,
      headline: "Workflow running",
      explanation: `The workflow is ${input.runStatus}${stage}. Approval becomes available only after verification and the SonarQube quality gate pass.`,
    };
  }

  if (input.pushStatus === "pushed") {
    return {
      kind: "pushed",
      canApprove: false,
      headline: "Fix pushed",
      explanation: "The human-approved fix has been pushed. PR Nightwatch never merges pull requests.",
    };
  }

  if (input.approvalDecision === "rejected") {
    return {
      kind: "rejected",
      canApprove: false,
      headline: "Approval rejected",
      explanation: "A human rejected the proposed fix. No push was performed.",
    };
  }

  if (
    input.verificationStatus === "failed" ||
    input.lastErrorCode === "VERIFICATION_NOT_PASSED"
  ) {
    return {
      kind: "blocked_verification",
      canApprove: false,
      headline: "Approval unavailable: verification failed",
      explanation: verificationBlockedExplanation(input),
    };
  }

  if (
    input.qualityGateStatus === "failed" ||
    input.qualityGatePassed === false ||
    input.lastErrorCode === "QUALITY_GATE_NOT_PASSED"
  ) {
    return {
      kind: "blocked_quality_gate",
      canApprove: false,
      headline: "Approval unavailable: SonarQube quality gate failed",
      explanation: qualityGateBlockedExplanation(input),
    };
  }

  if (input.pushStatus === "failed") {
    return {
      kind: "push_failed",
      canApprove: false,
      headline: "Push failed",
      explanation: input.lastErrorMessage
        ? `The recorded push failed: ${input.lastErrorMessage}`
        : "The recorded push failed. Approval is not active for this run.",
    };
  }

  if (input.approvalDecision === "approved") {
    return {
      kind: "approved",
      canApprove: false,
      headline: "Fix approved",
      explanation: "A human approved the fix. No further approval action is active for this run.",
    };
  }

  if (input.runStatus === "waiting_approval") {
    if (input.verificationStatus !== "passed") {
      return {
        kind: "blocked_verification",
        canApprove: false,
        headline: "Approval unavailable: verification not passed",
        explanation: verificationBlockedExplanation(input),
      };
    }
    if (input.qualityGateStatus !== "passed" || input.qualityGatePassed !== true) {
      return {
        kind: "blocked_quality_gate",
        canApprove: false,
        headline: "Approval unavailable: SonarQube quality gate not passed",
        explanation: qualityGateBlockedExplanation(input),
      };
    }
    if (!input.hasProposedFix) {
      return {
        kind: "no_proposed_fix",
        canApprove: false,
        headline: "Approval unavailable: no proposed fix",
        explanation:
          "No modified files or proposed diff are recorded. Approval is only offered when a proposed fix exists.",
      };
    }
    return {
      kind: "awaiting_approval",
      canApprove: true,
      headline: "Human approval required before push",
      explanation:
        "Approval is required before the verified fix is pushed to the PR branch. Nothing is pushed or merged automatically.",
    };
  }

  if (input.runStatus === "succeeded") {
    return {
      kind: "completed",
      canApprove: false,
      headline: "Workflow completed",
      explanation: "The workflow completed without a push. Approval is not active for this run.",
    };
  }

  if (input.runStatus === "failed") {
    return {
      kind: "failed",
      canApprove: false,
      headline: "Workflow failed",
      explanation: input.lastErrorMessage
        ? `The workflow failed: ${input.lastErrorMessage}`
        : "The workflow failed. Approval is not active for this run.",
    };
  }

  return {
    kind: "inactive",
    canApprove: false,
    headline: "Workflow inactive",
    explanation: `The workflow is ${input.runStatus}. Approval is not active for this run.`,
  };
}
