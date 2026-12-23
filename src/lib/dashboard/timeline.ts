import type {
  PersistedOrchestrationRun,
  PersistedOrchestrationRunEvent,
} from "@/db/repositories/orchestration-runs";
import type { PersistedVerificationRecord } from "@/db/repositories/verifications";
import {
  summarizeDetailedCiChecks,
  type DetailedCiSummary,
} from "@/lib/ci-status";
import type {
  CiCheckRecord,
  QualityGateEvaluation,
  WorkflowRunRecord,
} from "@/types/domain";
import type { CanonicalRunState } from "./lifecycle";

/**
 * Derives an honest per-stage view of the PR Nightwatch workflow from
 * persisted orchestration runs, events, and domain evidence (GitHub CI checks,
 * verification reports, SonarQube quality gate, approval, push).
 * Stage completion (agent ran) is never conflated with stage outcome (passed vs failed).
 */

export type StageState =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "waiting_approval"
  | "skipped";

export interface StageDetailItem {
  label: string;
  value: string;
  tone?: "default" | "muted" | "danger" | "success";
  mono?: boolean;
  href?: string;
}

export interface StageDetails {
  summary?: string;
  items?: StageDetailItem[];
  error?: string;
}

export interface WorkflowStageView {
  id: string;
  label: string;
  state: StageState;
  /** Optional human-readable badge override (e.g. "Failing", "Cancelled", "Unavailable"). */
  badgeLabel?: string;
  /** Terminal/event timestamp for the stage (completion, failure, etc.). */
  timestamp: string | null;
  /** When the stage is known to have started (actual timestamp). */
  startedAt: string | null;
  /** When the stage ended (completed/failed). Null while running/pending. */
  completedAt: string | null;
  message: string | null;
  details?: StageDetails;
}

export interface WorkflowTimelineContext {
  prNumber?: number | null;
  prState?: string | null;
  ciChecks?: readonly CiCheckRecord[];
  ciSummary?: DetailedCiSummary | null;
  workflowRuns?: readonly WorkflowRunRecord[];
  verification?: PersistedVerificationRecord | null;
  qualityGate?: QualityGateEvaluation | null;
}

export const WORKFLOW_STAGES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "input", label: "Input" },
  { id: "pr_monitor", label: "PR Monitor" },
  { id: "github_ci", label: "GitHub CI" },
  { id: "failure_investigator", label: "Failure Investigator" },
  { id: "coding_worker", label: "Coding Worker" },
  { id: "verification", label: "Verification" },
  { id: "sonarqube_gate", label: "SonarQube Gate" },
  { id: "push_approval", label: "Human Approval" },
  { id: "github_push", label: "Push" },
];

export const WORKFLOW_STAGE_DESCRIPTIONS: Record<string, string> = {
  input: "Receives the pull request and initializes the workflow with repository and PR details.",
  pr_monitor: "Executes the PR Monitor agent to sync PR metadata, checks, and workflow runs from GitHub.",
  github_ci: "Actual GitHub PR check status (passing, failing, pending, cancelled, skipped, or unavailable).",
  failure_investigator: "Analyzes failures, inspects logs and identifies the likely root cause using AI.",
  coding_worker: "Uses Tirion to fix the identified issue in an isolated workspace and generate a proposed code change.",
  verification: "Runs tests and lint checks to validate the proposed code changes.",
  sonarqube_gate: "Analyzes code quality, bugs and security findings and evaluates the SonarQube quality gate.",
  push_approval: "Presents the proposed changes for human review and requires explicit approval before pushing.",
  github_push: "Pushes the approved changes to the GitHub pull request.",
};

export function workflowStageLabel(stageId: string | null | undefined): string | null {
  if (!stageId) return null;
  return WORKFLOW_STAGES.find((s) => s.id === stageId)?.label ?? stageId;
}

interface StageAccumulator {
  state: StageState;
  badgeLabel?: string;
  timestamp: string | null;
  startedAt: string | null;
  completedAt: string | null;
  message: string | null;
  details?: StageDetails;
}

function toIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function minIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a <= b ? a : b;
}

function deriveGitHubCiStage(context?: WorkflowTimelineContext): StageAccumulator {
  const ciSummary =
    context?.ciSummary ??
    (context?.ciChecks ? summarizeDetailedCiChecks(context.ciChecks) : null);

  if (!ciSummary || ciSummary.total === 0) {
    return {
      state: "pending",
      badgeLabel: "Unavailable",
      timestamp: null,
      startedAt: null,
      completedAt: null,
      message: "GitHub check data unavailable",
      details: context?.prNumber
        ? {
            summary: "No GitHub checks have been synced for this PR head commit.",
            items: [
              {
                label: "PR checks",
                value: `View PR #${context.prNumber} checks`,
                href: `/pull-requests/${context.prNumber}`,
              },
            ],
          }
        : undefined,
    };
  }

  const failingWorkflowRun = context?.workflowRuns?.find(
    (r) => r.normalizedStatus === "failing"
  );
  const firstWorkflowRun = context?.workflowRuns?.[0];

  if (ciSummary.overallStatus === "failing") {
    const names = ciSummary.failingChecks.map((c) => c.name);
    const items: StageDetailItem[] = [
      {
        label: "Failure count",
        value: `${ciSummary.failing} of ${ciSummary.total} checks failed`,
        tone: "danger",
      },
      {
        label: "Failing checks",
        value: names.join(", "),
        tone: "danger",
      },
    ];
    if (ciSummary.passing > 0) {
      items.push({
        label: "Passing checks",
        value: `${ciSummary.passing}`,
        tone: "success",
      });
    }
    if (ciSummary.pending > 0) {
      items.push({
        label: "Pending checks",
        value: `${ciSummary.pending}`,
      });
    }
    const firstFailingUrl =
      ciSummary.failingChecks.find((c) => c.detailsUrl)?.detailsUrl ??
      failingWorkflowRun?.htmlUrl ??
      firstWorkflowRun?.htmlUrl ??
      null;
    if (firstFailingUrl) {
      items.push({
        label: "Failure details",
        value: "Open GitHub check details",
        href: firstFailingUrl,
      });
    }
    if (context?.prNumber) {
      items.push({
        label: "PR logs & checks",
        value: `Inspect PR #${context.prNumber} logs`,
        href: `/pull-requests/${context.prNumber}`,
      });
    }

    return {
      state: "failed",
      badgeLabel: "Failing",
      timestamp: null,
      startedAt: null,
      completedAt: null,
      message: `${ciSummary.failing} of ${ciSummary.total} GitHub check${ciSummary.failing === 1 ? "" : "s"} failed (${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""})`,
      details: {
        summary: `GitHub reported ${ciSummary.failing} failing check${ciSummary.failing === 1 ? "" : "s"} out of ${ciSummary.total}.`,
        error: `Failing: ${names.join(", ")}`,
        items,
      },
    };
  }

  if (ciSummary.overallStatus === "pending") {
    const names = ciSummary.pendingChecks.map((c) => c.name);
    const items: StageDetailItem[] = [
      {
        label: "Pending checks",
        value: `${ciSummary.pending} of ${ciSummary.total} (${names.join(", ")})`,
      },
    ];
    if (ciSummary.passing > 0) {
      items.push({
        label: "Passing",
        value: `${ciSummary.passing}`,
        tone: "success",
      });
    }
    if (context?.prNumber) {
      items.push({
        label: "PR checks",
        value: `View PR #${context.prNumber}`,
        href: `/pull-requests/${context.prNumber}`,
      });
    }
    return {
      state: "running",
      badgeLabel: "Pending",
      timestamp: null,
      startedAt: null,
      completedAt: null,
      message: `${ciSummary.pending} of ${ciSummary.total} GitHub check${ciSummary.pending === 1 ? "" : "s"} pending`,
      details: {
        summary: `Waiting on ${ciSummary.pending} pending GitHub check${ciSummary.pending === 1 ? "" : "s"}.`,
        items,
      },
    };
  }

  if (ciSummary.overallStatus === "passing") {
    return {
      state: "completed",
      badgeLabel: "Passing",
      timestamp: null,
      startedAt: null,
      completedAt: null,
      message: `${ciSummary.passing}/${ciSummary.total} GitHub checks passed`,
      details: {
        summary: `All ${ciSummary.passing} active GitHub checks passed.`,
        items: [
          {
            label: "Passing checks",
            value: `${ciSummary.passing} of ${ciSummary.total}`,
            tone: "success",
          },
          ...(ciSummary.skipped > 0
            ? [{ label: "Skipped", value: `${ciSummary.skipped}`, tone: "muted" as const }]
            : []),
        ],
      },
    };
  }

  if (ciSummary.overallStatus === "cancelled") {
    const names = ciSummary.cancelledChecks.map((c) => c.name);
    return {
      state: "skipped",
      badgeLabel: "Cancelled",
      timestamp: null,
      startedAt: null,
      completedAt: null,
      message: `${ciSummary.cancelled} GitHub check${ciSummary.cancelled === 1 ? "" : "s"} cancelled (${names.join(", ")})`,
      details: {
        summary: "GitHub checks were cancelled.",
        items: [{ label: "Cancelled checks", value: names.join(", "), tone: "muted" }],
      },
    };
  }

  if (ciSummary.overallStatus === "skipped") {
    const names = ciSummary.skippedChecks.map((c) => c.name);
    return {
      state: "skipped",
      badgeLabel: "Skipped",
      timestamp: null,
      startedAt: null,
      completedAt: null,
      message: `${ciSummary.skipped} GitHub check${ciSummary.skipped === 1 ? "" : "s"} skipped (${names.join(", ")})`,
      details: {
        summary: "GitHub checks were skipped.",
        items: [{ label: "Skipped checks", value: names.join(", "), tone: "muted" }],
      },
    };
  }

  return {
    state: "pending",
    badgeLabel: "Unavailable",
    timestamp: null,
    startedAt: null,
    completedAt: null,
    message: "GitHub check data unavailable",
  };
}

function evaluateStageCompletedOutcome(
  nodeId: string,
  event: PersistedOrchestrationRunEvent,
  run: PersistedOrchestrationRun,
  context?: WorkflowTimelineContext
): { state: StageState; badgeLabel?: string; message: string | null; isTerminalFailure: boolean } {
  const meta = event.metadata ?? {};

  if (nodeId === "coding_worker") {
    const status = typeof meta.status === "string" ? meta.status : null;
    const hasWorkspace =
      typeof meta.hasWorkspace === "boolean"
        ? meta.hasWorkspace
        : typeof meta.workspaceId === "string"
          ? meta.workspaceId.length > 0
          : null;
    if (
      status === "failed" ||
      (status !== null && hasWorkspace === false && status !== "completed") ||
      run.currentStage === "final_no_workspace"
    ) {
      return {
        state: "failed",
        badgeLabel: "Failed",
        message:
          typeof meta.reason === "string"
            ? meta.reason
            : event.message ?? "Coding worker failed to generate a fix workspace",
        isTerminalFailure: true,
      };
    }
    return { state: "completed", message: event.message, isTerminalFailure: false };
  }

  if (nodeId === "verification") {
    const metaStatus = typeof meta.overallStatus === "string" ? meta.overallStatus : null;
    const dbStatus = context?.verification?.overallStatus ?? null;
    const effective = metaStatus ?? dbStatus;
    if (effective === "failed" || effective === "inconclusive") {
      return {
        state: "failed",
        badgeLabel: "Failed",
        message: `Verification ${effective}: tests or lint checks did not pass`,
        isTerminalFailure: true,
      };
    }
    if (effective === "passed") {
      return {
        state: "completed",
        badgeLabel: "Passed",
        message: "Verification tests and lint checks passed",
        isTerminalFailure: false,
      };
    }
    if (run.currentStage === "final_blocked_verification") {
      return {
        state: "failed",
        badgeLabel: "Failed",
        message: "Verification did not pass",
        isTerminalFailure: true,
      };
    }
    return { state: "completed", message: event.message, isTerminalFailure: false };
  }

  if (nodeId === "sonarqube_gate") {
    const metaGate = typeof meta.gateStatus === "string" ? meta.gateStatus : null;
    const metaPassed = typeof meta.passed === "boolean" ? meta.passed : null;
    const dbGate = context?.qualityGate?.status ?? null;
    const effective = metaGate ?? dbGate;

    if (effective === "failed" || metaPassed === false) {
      return {
        state: "failed",
        badgeLabel: "Failed",
        message:
          (typeof meta.reason === "string" ? meta.reason : null) ??
          context?.qualityGate?.reason ??
          "SonarQube quality gate failed",
        isTerminalFailure: true,
      };
    }
    if (effective === "pending") {
      return {
        state: "running",
        badgeLabel: "Pending",
        message:
          (typeof meta.reason === "string" ? meta.reason : null) ??
          context?.qualityGate?.reason ??
          "SonarQube quality gate pending",
        isTerminalFailure: false,
      };
    }
    if (effective === "missing" && run.currentStage === "final_blocked_quality_gate") {
      return {
        state: "failed",
        badgeLabel: "Missing",
        message:
          (typeof meta.reason === "string" ? meta.reason : null) ??
          context?.qualityGate?.reason ??
          "SonarQube quality gate check missing",
        isTerminalFailure: true,
      };
    }
    if (effective === "passed" || metaPassed === true) {
      return {
        state: "completed",
        badgeLabel: "Passed",
        message: "SonarQube quality gate passed",
        isTerminalFailure: false,
      };
    }
    if (run.currentStage === "final_blocked_quality_gate") {
      return {
        state: "failed",
        badgeLabel: "Failed",
        message: "SonarQube quality gate blocked workflow",
        isTerminalFailure: true,
      };
    }
    return { state: "completed", message: event.message, isTerminalFailure: false };
  }

  return { state: "completed", message: event.message, isTerminalFailure: false };
}

export function deriveWorkflowTimeline(
  run: PersistedOrchestrationRun,
  events: PersistedOrchestrationRunEvent[],
  canonical?: CanonicalRunState,
  context?: WorkflowTimelineContext
): WorkflowStageView[] {
  const stageState = new Map<string, StageAccumulator>();
  const set = (
    stageId: string,
    patch: Partial<StageAccumulator> & { state: StageState; timestamp: string | null }
  ) => {
    const prev = stageState.get(stageId);
    stageState.set(stageId, {
      state: patch.state,
      badgeLabel: patch.badgeLabel ?? prev?.badgeLabel,
      timestamp: patch.timestamp,
      startedAt: patch.startedAt !== undefined ? patch.startedAt : (prev?.startedAt ?? null),
      completedAt: patch.completedAt !== undefined ? patch.completedAt : (prev?.completedAt ?? null),
      message: patch.message ?? prev?.message ?? null,
      details: patch.details ?? prev?.details,
    });
  };

  const sorted = [...events].sort((a, b) =>
    a.createdAt === b.createdAt ? a.id - b.id : a.createdAt < b.createdAt ? -1 : 1
  );

  const runStarted = toIso(run.startedAt) ?? toIso(run.createdAt);
  let failedStageIndex = -1;

  // Seed stage start/completion from explicit stage events when available.
  for (const event of sorted) {
    const nodeId =
      typeof event.metadata?.nodeId === "string" ? event.metadata.nodeId : null;
    const ts = toIso(event.createdAt);
    if (!nodeId || !ts) continue;

    if (event.eventType === "workflow_started") {
      set("input", { state: "completed", timestamp: ts, startedAt: ts, completedAt: ts, message: event.message });
      continue;
    }

    if ((event.eventType as string) === "stage_started") {
      const prev = stageState.get(nodeId);
      set(nodeId, {
        state: prev?.state ?? "running",
        timestamp: prev?.timestamp ?? ts,
        startedAt: minIso(prev?.startedAt ?? null, ts),
        message: prev?.message ?? null,
      });
      continue;
    }

    if (event.eventType === "stage_completed") {
      const prev = stageState.get(nodeId);
      const outcome = evaluateStageCompletedOutcome(nodeId, event, run, context);
      set(nodeId, {
        state: outcome.state,
        badgeLabel: outcome.badgeLabel,
        timestamp: ts,
        startedAt: prev?.startedAt ?? null,
        completedAt: outcome.state === "running" ? null : ts,
        message: outcome.message,
      });
      if (outcome.isTerminalFailure) {
        const idx = WORKFLOW_STAGES.findIndex((s) => s.id === nodeId);
        if (idx >= 0 && (failedStageIndex < 0 || idx < failedStageIndex)) {
          failedStageIndex = idx;
        }
      }
    }
  }

  // Always derive the GitHub CI stage from actual GitHub check status,
  // independent of whether PR Monitor agent succeeded.
  const ciAcc = deriveGitHubCiStage(context);
  const prMonitorAcc = stageState.get("pr_monitor");
  if (prMonitorAcc?.completedAt) {
    ciAcc.timestamp = prMonitorAcc.completedAt;
    ciAcc.completedAt = ciAcc.state === "running" || ciAcc.state === "pending" ? null : prMonitorAcc.completedAt;
  }
  stageState.set("github_ci", ciAcc);

  // Terminal / gate events override the seed.
  for (const event of sorted) {
    const stage = event.stage;
    const ts = toIso(event.createdAt);
    switch (event.eventType) {
      case "approval_requested":
        set(stage ?? "push_approval", {
          state: "waiting_approval",
          timestamp: ts,
          startedAt: ts ?? stageState.get(stage ?? "push_approval")?.startedAt ?? null,
          message: event.message,
        });
        break;
      case "approval_granted":
        set(stage ?? "push_approval", {
          state: "completed",
          timestamp: ts,
          completedAt: ts,
          message: event.message,
        });
        break;
      case "approval_rejected":
        set(stage ?? "push_approval", {
          state: "failed",
          timestamp: ts,
          completedAt: ts,
          message: event.message,
        });
        failedStageIndex = WORKFLOW_STAGES.findIndex((s) => s.id === (stage ?? "push_approval"));
        break;
      case "push_completed":
        set("github_push", { state: "completed", timestamp: ts, completedAt: ts, message: event.message });
        break;
      case "push_failed":
        set("github_push", { state: "failed", timestamp: ts, completedAt: ts, message: event.message });
        failedStageIndex = WORKFLOW_STAGES.findIndex((s) => s.id === "github_push");
        break;
      case "workflow_failed": {
        const failedStage = stage ?? run.currentStage;
        if (failedStage) {
          const index = WORKFLOW_STAGES.findIndex((s) => s.id === failedStage);
          if (index >= 0) {
            const existing = stageState.get(failedStage);
            if (existing?.state !== "completed") {
              set(failedStage, { state: "failed", timestamp: ts, completedAt: ts, message: event.message });
              if (failedStageIndex < 0 || index < failedStageIndex) {
                failedStageIndex = index;
              }
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }

  // Reconcile domain evidence if stage events were absent or incomplete.
  if (context?.verification && !stageState.has("verification")) {
    if (context.verification.overallStatus === "failed" || context.verification.overallStatus === "inconclusive") {
      set("verification", {
        state: "failed",
        badgeLabel: "Failed",
        timestamp: toIso(context.verification.createdAt),
        completedAt: toIso(context.verification.createdAt),
        message: `Verification ${context.verification.overallStatus}`,
      });
      const idx = WORKFLOW_STAGES.findIndex((s) => s.id === "verification");
      if (idx >= 0 && (failedStageIndex < 0 || idx < failedStageIndex)) failedStageIndex = idx;
    }
  }

  if (context?.qualityGate && !stageState.has("sonarqube_gate")) {
    if (context.qualityGate.status === "failed") {
      set("sonarqube_gate", {
        state: "failed",
        badgeLabel: "Failed",
        timestamp: null,
        completedAt: null,
        message: context.qualityGate.reason,
      });
      const idx = WORKFLOW_STAGES.findIndex((s) => s.id === "sonarqube_gate");
      if (idx >= 0 && (failedStageIndex < 0 || idx < failedStageIndex)) failedStageIndex = idx;
    }
  }

  // Reconcile terminal/decided canonical state if events were missed (e.g. crash after push).
  if (canonical) {
    if (canonical.state === "fix_pushed") {
      const approvedTs = toIso(canonical.decidedAt) ?? toIso(canonical.pushedAt);
      const pushedTs = toIso(canonical.pushedAt);
      if (stageState.get("push_approval")?.state !== "completed") {
        set("push_approval", {
          state: "completed",
          timestamp: approvedTs,
          completedAt: approvedTs,
          message: "Human approved workflow resume",
        });
      }
      if (stageState.get("github_push")?.state !== "completed") {
        set("github_push", {
          state: "completed",
          timestamp: pushedTs,
          completedAt: pushedTs,
          message: canonical.pushedCommitSha
            ? `Pushed commit ${canonical.pushedCommitSha}`
            : "GitHub push completed",
        });
      }
    } else if (canonical.state === "rejected") {
      const rejectedTs = toIso(canonical.decidedAt);
      set("push_approval", {
        state: "failed",
        timestamp: rejectedTs,
        completedAt: rejectedTs,
        message: "Human rejected workflow resume",
      });
      failedStageIndex = WORKFLOW_STAGES.findIndex((s) => s.id === "push_approval");
    } else if (canonical.state === "push_failed") {
      if (canonical.approvalDecision === "approved" && stageState.get("push_approval")?.state !== "completed") {
        const approvedTs = toIso(canonical.decidedAt);
        set("push_approval", {
          state: "completed",
          timestamp: approvedTs,
          completedAt: approvedTs,
          message: "Human approved workflow resume",
        });
      }
      set("github_push", {
        state: "failed",
        timestamp: toIso(run.lastTransitionAt),
        completedAt: toIso(run.lastTransitionAt),
        message: canonical.errorMessage ?? "GitHub push failed",
      });
      failedStageIndex = WORKFLOW_STAGES.findIndex((s) => s.id === "github_push");
    } else if (canonical.state === "pushing") {
      const approvedTs = toIso(canonical.decidedAt);
      if (stageState.get("push_approval")?.state !== "completed") {
        set("push_approval", {
          state: "completed",
          timestamp: approvedTs,
          completedAt: approvedTs,
          message: "Human approved workflow resume",
        });
      }
      set("github_push", {
        state: "running",
        timestamp: toIso(run.lastTransitionAt),
        startedAt: toIso(run.lastTransitionAt),
        completedAt: null,
        message: "Pushing approved fix to GitHub",
      });
    }
  }

  // Derive missing start times from the previous stage's terminal timestamp (actual event times).
  let previousTerminal: string | null = runStarted;
  for (const stage of WORKFLOW_STAGES) {
    if (stage.id === "github_ci") continue;
    const acc = stageState.get(stage.id);
    if (acc) {
      if (!acc.startedAt && previousTerminal) {
        acc.startedAt = previousTerminal;
        stageState.set(stage.id, acc);
      }
      if (acc.completedAt) previousTerminal = acc.completedAt;
      else if (acc.timestamp && (acc.state === "failed" || acc.state === "waiting_approval" || acc.state === "completed")) {
        previousTerminal = acc.timestamp;
      }
    }
  }

  const stoppedEarly =
    run.status === "succeeded" &&
    (run.currentStage === "final_no_findings" ||
      run.currentStage === "final_no_workspace" ||
      run.currentStage === "final_blocked_verification" ||
      run.currentStage === "final_blocked_quality_gate");

  // Fill remaining stages based on the authoritative run status.
  const views: WorkflowStageView[] = WORKFLOW_STAGES.map((stage, index) => {
    const existing = stageState.get(stage.id);
    if (existing) {
      return { id: stage.id, label: stage.label, ...existing };
    }
    if (failedStageIndex >= 0 && index > failedStageIndex) {
      return {
        id: stage.id,
        label: stage.label,
        state: "skipped" as StageState,
        timestamp: null,
        startedAt: null,
        completedAt: null,
        message: null,
      };
    }
    if (stoppedEarly) {
      return {
        id: stage.id,
        label: stage.label,
        state: "skipped" as StageState,
        timestamp: null,
        startedAt: null,
        completedAt: null,
        message: null,
      };
    }
    if (run.status === "running" && run.currentStage === stage.id) {
      const startedAt = toIso(run.lastTransitionAt) ?? previousTerminalForIndex(index, stageState, runStarted);
      return {
        id: stage.id,
        label: stage.label,
        state: "running" as StageState,
        timestamp: startedAt,
        startedAt,
        completedAt: null,
        message: null,
      };
    }
    if (stage.id === "input" && runStarted) {
      return {
        id: stage.id,
        label: stage.label,
        state: "completed" as StageState,
        timestamp: runStarted,
        startedAt: runStarted,
        completedAt: runStarted,
        message: null,
      };
    }
    return {
      id: stage.id,
      label: stage.label,
      state: "pending" as StageState,
      timestamp: null,
      startedAt: null,
      completedAt: null,
      message: null,
    };
  });

  return views;
}

function previousTerminalForIndex(
  index: number,
  stageState: Map<string, StageAccumulator>,
  runStarted: string | null
): string | null {
  for (let i = index - 1; i >= 0; i--) {
    const s = WORKFLOW_STAGES[i];
    const acc = stageState.get(s.id);
    if (!acc) continue;
    if (acc.completedAt) return acc.completedAt;
    if (acc.timestamp && (acc.state === "failed" || acc.state === "waiting_approval" || acc.state === "completed")) {
      return acc.timestamp;
    }
  }
  return runStarted;
}
