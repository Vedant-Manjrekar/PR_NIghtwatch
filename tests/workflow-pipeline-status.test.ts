import { describe, expect, it } from "vitest";
import type {
  PersistedOrchestrationRun,
  PersistedOrchestrationRunEvent,
} from "@/db/repositories/orchestration-runs";
import type { PersistedVerificationRecord } from "@/db/repositories/verifications";
import type { VerificationOverallStatus } from "@/lib/agents/verification/types";
import type { CiCheckRecord, QualityGateEvaluation } from "@/types/domain";
import { deriveCanonicalRunState } from "@/lib/dashboard/lifecycle";
import { deriveWorkflowTimeline } from "@/lib/dashboard/timeline";

function makeRun(
  overrides: Partial<PersistedOrchestrationRun> = {}
): PersistedOrchestrationRun {
  return {
    id: 1,
    omegaRunId: "run-test-1",
    workflowId: "pr-nightwatch-orchestration",
    prNumber: 42,
    findingIndex: 0,
    status: "running",
    omegaStatus: "running",
    currentStage: "pr_monitor",
    approvalId: null,
    approvalDecision: null,
    runStorePath: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    startedAt: "2026-12-23T10:00:00.000Z",
    completedAt: null,
    lastTransitionAt: "2026-12-23T10:05:00.000Z",
    createdAt: "2026-12-23T10:00:00.000Z",
    updatedAt: "2026-12-23T10:05:00.000Z",
    instanceId: "runner-1",
    ownerPid: 1234,
    ownerStartedAt: "2026-12-23T10:00:00.000Z",
    heartbeatAt: "2026-12-23T10:05:00.000Z",
    leaseExpiresAt: "2026-12-23T10:15:00.000Z",
    attempt: 1,
    idempotencyKey: "pr-42",
    resultOmegaRunId: null,
    resumedFromRunId: null,
    reconciliationCount: 0,
    ...overrides,
  };
}

function makeEvent(
  id: number,
  eventType: PersistedOrchestrationRunEvent["eventType"],
  nodeId: string,
  createdAt: string,
  metadata: Record<string, unknown> = {},
  message: string | null = null
): PersistedOrchestrationRunEvent {
  return {
    id,
    omegaRunId: "run-test-1",
    eventType,
    fromStatus: null,
    toStatus: null,
    stage: nodeId,
    message: message ?? `Stage ${nodeId} ${eventType}`,
    metadata: { nodeId, ...metadata },
    createdAt,
  };
}

function makeCheck(
  id: number,
  name: string,
  normalizedStatus: CiCheckRecord["normalizedStatus"],
  overrides: Partial<CiCheckRecord> = {}
): CiCheckRecord {
  return {
    id,
    prNumber: 42,
    githubCheckId: 1000 + id,
    headSha: "abc1234",
    name,
    appName: "GitHub Actions",
    appSlug: "github-actions",
    checkKind: "ci",
    status: normalizedStatus === "pending" ? "in_progress" : "completed",
    conclusion:
      normalizedStatus === "passing"
        ? "success"
        : normalizedStatus === "failing"
          ? "failure"
          : normalizedStatus === "pending"
            ? null
            : "neutral",
    normalizedStatus,
    detailsUrl: `https://github.com/org/repo/runs/${1000 + id}`,
    startedAt: "2026-12-23T10:00:00.000Z",
    completedAt: normalizedStatus === "pending" ? null : "2026-12-23T10:01:00.000Z",
    syncedAt: "2026-12-23T10:01:05.000Z",
    ...overrides,
  };
}

function makeVerification(
  overallStatus: VerificationOverallStatus
): PersistedVerificationRecord {
  return {
    id: 1,
    prNumber: 42,
    workspaceId: "ws-42",
    headSha: "abc1234",
    overallStatus,
    report: {
      agent: "verification",
      prNumber: 42,
      workspaceId: "ws-42",
      headSha: "abc1234",
      overallStatus,
      modifiedFiles: ["src/index.ts"],
      createdAt: "2026-12-23T10:03:00.000Z",
    } as unknown as PersistedVerificationRecord["report"],
    createdAt: "2026-12-23T10:03:00.000Z",
  };
}

function makeGate(
  status: QualityGateEvaluation["status"]
): QualityGateEvaluation {
  return {
    prNumber: 42,
    headSha: "abc1234",
    status,
    passed: status === "passed",
    checkName: "SonarCloud Code Analysis",
    appName: "SonarCloud",
    appSlug: "sonarcloud",
    checkStatus: status === "pending" ? "in_progress" : "completed",
    conclusion: status === "passed" ? "success" : status === "failed" ? "failure" : null,
    detailsUrl: "https://sonarcloud.io/project/overview",
    reason:
      status === "passed"
        ? "SonarQube Quality Gate passed"
        : status === "failed"
          ? "SonarQube Quality Gate failed: 2 new bugs"
          : `SonarQube Quality Gate is ${status}`,
  };
}

function stageById(stages: ReturnType<typeof deriveWorkflowTimeline>, id: string) {
  const s = stages.find((item) => item.id === id);
  if (!s) throw new Error(`Missing stage ${id}`);
  return s;
}

describe("Workflow pipeline status accuracy", () => {
  it("1. PR CI failing, all internal agents completed successfully", () => {
    const run = makeRun({
      status: "waiting_approval",
      currentStage: "push_approval",
      approvalId: "approval-1",
    });
    const events: PersistedOrchestrationRunEvent[] = [
      makeEvent(1, "workflow_started", "input", "2026-12-23T10:00:00.000Z"),
      makeEvent(2, "stage_completed", "pr_monitor", "2026-12-23T10:01:00.000Z"),
      makeEvent(3, "stage_completed", "failure_investigator", "2026-12-23T10:02:00.000Z"),
      makeEvent(4, "stage_completed", "coding_worker", "2026-12-23T10:03:00.000Z", { workspaceId: "ws-42", status: "completed" }),
      makeEvent(5, "stage_completed", "verification", "2026-12-23T10:04:00.000Z", { overallStatus: "passed" }),
      makeEvent(6, "stage_completed", "sonarqube_gate", "2026-12-23T10:04:30.000Z", { gateStatus: "passed", passed: true }),
      makeEvent(7, "approval_requested", "push_approval", "2026-12-23T10:05:00.000Z"),
    ];
    const ciChecks = [
      makeCheck(1, "unit-tests", "failing"),
      makeCheck(2, "typecheck", "failing"),
      makeCheck(3, "lint", "passing"),
    ];

    const canonical = deriveCanonicalRunState({
      run,
      prState: "open",
      ciChecks,
      verificationStatus: "passed",
      qualityGateStatus: "passed",
    });

    expect(canonical.state).toBe("awaiting_approval");
    expect(canonical.prCiStatus).toBe("failing");
    expect(canonical.prCiFailingCount).toBe(2);

    const timeline = deriveWorkflowTimeline(run, events, canonical, {
      prNumber: 42,
      prState: "open",
      ciChecks,
      verification: makeVerification("passed"),
      qualityGate: makeGate("passed"),
    });

    expect(stageById(timeline, "pr_monitor").state).toBe("completed");
    expect(stageById(timeline, "github_ci").state).toBe("failed");
    expect(stageById(timeline, "github_ci").badgeLabel).toBe("Failing");
    expect(stageById(timeline, "github_ci").message).toContain("2 of 3 GitHub checks failed");
    expect(stageById(timeline, "github_ci").message).toContain("unit-tests");
    expect(stageById(timeline, "github_ci").details?.items?.some((i) => i.href?.includes("github.com"))).toBe(true);
    expect(stageById(timeline, "failure_investigator").state).toBe("completed");
    expect(stageById(timeline, "coding_worker").state).toBe("completed");
    expect(stageById(timeline, "verification").state).toBe("completed");
    expect(stageById(timeline, "sonarqube_gate").state).toBe("completed");
    expect(stageById(timeline, "push_approval").state).toBe("waiting_approval");
    expect(stageById(timeline, "github_push").state).toBe("pending");
  });

  it("2. PR CI passing, workflow still running", () => {
    const run = makeRun({
      status: "running",
      currentStage: "coding_worker",
    });
    const events: PersistedOrchestrationRunEvent[] = [
      makeEvent(1, "workflow_started", "input", "2026-12-23T10:00:00.000Z"),
      makeEvent(2, "stage_completed", "pr_monitor", "2026-12-23T10:01:00.000Z"),
      makeEvent(3, "stage_completed", "failure_investigator", "2026-12-23T10:02:00.000Z"),
    ];
    const ciChecks = [makeCheck(1, "ci-build", "passing")];

    const canonical = deriveCanonicalRunState({ run, prState: "open", ciChecks });
    expect(canonical.state).toBe("running");
    expect(canonical.prCiStatus).toBe("passing");

    const timeline = deriveWorkflowTimeline(run, events, canonical, {
      prNumber: 42,
      ciChecks,
    });

    expect(stageById(timeline, "github_ci").state).toBe("completed");
    expect(stageById(timeline, "github_ci").badgeLabel).toBe("Passing");
    expect(stageById(timeline, "coding_worker").state).toBe("running");
    expect(stageById(timeline, "verification").state).toBe("pending");
    expect(stageById(timeline, "github_push").state).toBe("pending");
  });

  it("3. Investigation successful, coding worker failed", () => {
    const run = makeRun({
      status: "succeeded",
      currentStage: "final_no_workspace",
      completedAt: "2026-12-23T10:03:00.000Z",
    });
    const events: PersistedOrchestrationRunEvent[] = [
      makeEvent(1, "workflow_started", "input", "2026-12-23T10:00:00.000Z"),
      makeEvent(2, "stage_completed", "pr_monitor", "2026-12-23T10:01:00.000Z"),
      makeEvent(3, "stage_completed", "failure_investigator", "2026-12-23T10:02:00.000Z"),
      makeEvent(4, "stage_completed", "coding_worker", "2026-12-23T10:03:00.000Z", {
        status: "failed",
        reason: "Tirion failed to produce a patch",
      }),
    ];
    const ciChecks = [makeCheck(1, "unit-tests", "failing")];

    const canonical = deriveCanonicalRunState({
      run,
      prState: "open",
      ciChecks,
      codingWorkerStatus: "failed",
    });
    expect(canonical.state).toBe("workflow_failed");
    expect(canonical.label).toBe("Coding worker failed");

    const timeline = deriveWorkflowTimeline(run, events, canonical, {
      prNumber: 42,
      ciChecks,
    });

    expect(stageById(timeline, "failure_investigator").state).toBe("completed");
    expect(stageById(timeline, "coding_worker").state).toBe("failed");
    expect(stageById(timeline, "verification").state).toBe("skipped");
    expect(stageById(timeline, "sonarqube_gate").state).toBe("skipped");
    expect(stageById(timeline, "push_approval").state).toBe("skipped");
    expect(stageById(timeline, "github_push").state).toBe("skipped");
  });

  it("4. Fix generated, verification failed", () => {
    const run = makeRun({
      status: "succeeded",
      currentStage: "final_blocked_verification",
      completedAt: "2026-12-23T10:04:00.000Z",
    });
    const events: PersistedOrchestrationRunEvent[] = [
      makeEvent(1, "workflow_started", "input", "2026-12-23T10:00:00.000Z"),
      makeEvent(2, "stage_completed", "pr_monitor", "2026-12-23T10:01:00.000Z"),
      makeEvent(3, "stage_completed", "failure_investigator", "2026-12-23T10:02:00.000Z"),
      makeEvent(4, "stage_completed", "coding_worker", "2026-12-23T10:03:00.000Z", {
        workspaceId: "ws-42",
        status: "completed",
      }),
      makeEvent(5, "stage_completed", "verification", "2026-12-23T10:04:00.000Z", {
        overallStatus: "failed",
      }),
    ];
    const ciChecks = [makeCheck(1, "unit-tests", "failing")];

    const canonical = deriveCanonicalRunState({
      run,
      prState: "open",
      ciChecks,
      verificationStatus: "failed",
    });
    expect(canonical.state).toBe("workflow_failed");
    expect(canonical.label).toBe("Verification failed");

    const timeline = deriveWorkflowTimeline(run, events, canonical, {
      prNumber: 42,
      ciChecks,
      verification: makeVerification("failed"),
    });

    expect(stageById(timeline, "coding_worker").state).toBe("completed");
    expect(stageById(timeline, "verification").state).toBe("failed");
    expect(stageById(timeline, "sonarqube_gate").state).toBe("skipped");
    expect(stageById(timeline, "push_approval").state).toBe("skipped");
    expect(stageById(timeline, "github_push").state).toBe("skipped");
  });

  it("5. Verification passed, SonarQube failed", () => {
    const run = makeRun({
      status: "succeeded",
      currentStage: "final_blocked_quality_gate",
      completedAt: "2026-12-23T10:04:30.000Z",
    });
    const events: PersistedOrchestrationRunEvent[] = [
      makeEvent(1, "workflow_started", "input", "2026-12-23T10:00:00.000Z"),
      makeEvent(2, "stage_completed", "pr_monitor", "2026-12-23T10:01:00.000Z"),
      makeEvent(3, "stage_completed", "failure_investigator", "2026-12-23T10:02:00.000Z"),
      makeEvent(4, "stage_completed", "coding_worker", "2026-12-23T10:03:00.000Z", {
        workspaceId: "ws-42",
        status: "completed",
      }),
      makeEvent(5, "stage_completed", "verification", "2026-12-23T10:04:00.000Z", {
        overallStatus: "passed",
      }),
      makeEvent(6, "stage_completed", "sonarqube_gate", "2026-12-23T10:04:30.000Z", {
        gateStatus: "failed",
        passed: false,
        reason: "SonarQube Quality Gate failed: 2 new bugs",
      }),
    ];
    const ciChecks = [makeCheck(1, "unit-tests", "failing")];

    const canonical = deriveCanonicalRunState({
      run,
      prState: "open",
      ciChecks,
      verificationStatus: "passed",
      qualityGateStatus: "failed",
    });
    expect(canonical.state).toBe("workflow_failed");
    expect(canonical.label).toBe("Quality gate failed");

    const timeline = deriveWorkflowTimeline(run, events, canonical, {
      prNumber: 42,
      ciChecks,
      verification: makeVerification("passed"),
      qualityGate: makeGate("failed"),
    });

    expect(stageById(timeline, "verification").state).toBe("completed");
    expect(stageById(timeline, "sonarqube_gate").state).toBe("failed");
    expect(stageById(timeline, "push_approval").state).toBe("skipped");
    expect(stageById(timeline, "github_push").state).toBe("skipped");
  });

  it("6. Verification and SonarQube passed, awaiting human approval", () => {
    const run = makeRun({
      status: "waiting_approval",
      currentStage: "push_approval",
      approvalId: "approval-1",
    });
    const events: PersistedOrchestrationRunEvent[] = [
      makeEvent(1, "workflow_started", "input", "2026-12-23T10:00:00.000Z"),
      makeEvent(2, "stage_completed", "pr_monitor", "2026-12-23T10:01:00.000Z"),
      makeEvent(3, "stage_completed", "failure_investigator", "2026-12-23T10:02:00.000Z"),
      makeEvent(4, "stage_completed", "coding_worker", "2026-12-23T10:03:00.000Z", { workspaceId: "ws-42" }),
      makeEvent(5, "stage_completed", "verification", "2026-12-23T10:04:00.000Z", { overallStatus: "passed" }),
      makeEvent(6, "stage_completed", "sonarqube_gate", "2026-12-23T10:04:30.000Z", { gateStatus: "passed", passed: true }),
      makeEvent(7, "approval_requested", "push_approval", "2026-12-23T10:05:00.000Z"),
    ];
    const ciChecks = [makeCheck(1, "unit-tests", "failing")];

    const canonical = deriveCanonicalRunState({
      run,
      prState: "open",
      ciChecks,
      verificationStatus: "passed",
      qualityGateStatus: "passed",
    });
    expect(canonical.state).toBe("awaiting_approval");

    const timeline = deriveWorkflowTimeline(run, events, canonical, {
      prNumber: 42,
      ciChecks,
      verification: makeVerification("passed"),
      qualityGate: makeGate("passed"),
    });

    expect(stageById(timeline, "verification").state).toBe("completed");
    expect(stageById(timeline, "sonarqube_gate").state).toBe("completed");
    expect(stageById(timeline, "push_approval").state).toBe("waiting_approval");
    expect(stageById(timeline, "github_push").state).toBe("pending");
  });

  it("7. Fix successfully pushed, PR still open", () => {
    const run = makeRun({
      status: "succeeded",
      currentStage: "github_push",
      approvalDecision: "approved",
      completedAt: "2026-12-23T10:06:00.000Z",
    });
    const events: PersistedOrchestrationRunEvent[] = [
      makeEvent(1, "workflow_started", "input", "2026-12-23T10:00:00.000Z"),
      makeEvent(2, "stage_completed", "pr_monitor", "2026-12-23T10:01:00.000Z"),
      makeEvent(3, "stage_completed", "failure_investigator", "2026-12-23T10:02:00.000Z"),
      makeEvent(4, "stage_completed", "coding_worker", "2026-12-23T10:03:00.000Z", { workspaceId: "ws-42" }),
      makeEvent(5, "stage_completed", "verification", "2026-12-23T10:04:00.000Z", { overallStatus: "passed" }),
      makeEvent(6, "stage_completed", "sonarqube_gate", "2026-12-23T10:04:30.000Z", { gateStatus: "passed", passed: true }),
      makeEvent(7, "approval_granted", "push_approval", "2026-12-23T10:05:30.000Z"),
      makeEvent(8, "push_completed", "github_push", "2026-12-23T10:06:00.000Z"),
    ];
    const ciChecks = [makeCheck(1, "unit-tests", "pending")];

    const canonical = deriveCanonicalRunState({
      run,
      prState: "open",
      ciChecks,
      executions: [
        {
          id: 1,
          prNumber: 42,
          workspaceId: "ws-42",
          omegaRunId: "run-test-1",
          approvalRecordId: 1,
          headBranch: "fix/ci",
          baseBranch: "main",
          originalHeadSha: "abc1234",
          pushedCommitSha: "def5678",
          status: "pushed",
          autonomous: false,
          commitMessage: "fix: resolve flaky test",
          modifiedFiles: ["src/index.ts"],
          errorMessage: null,
          intentKey: "intent-1",
          createdAt: "2026-12-23T10:06:00.000Z",
        },
      ],
    });

    expect(canonical.state).toBe("fix_pushed");
    expect(canonical.prState).toBe("open");
    expect(canonical.prCiStatus).toBe("pending");

    const timeline = deriveWorkflowTimeline(run, events, canonical, {
      prNumber: 42,
      prState: "open",
      ciChecks,
      verification: makeVerification("passed"),
      qualityGate: makeGate("passed"),
    });

    expect(stageById(timeline, "github_push").state).toBe("completed");
    expect(stageById(timeline, "github_ci").state).toBe("running");
    expect(stageById(timeline, "github_ci").badgeLabel).toBe("Pending");
  });

  it("8. GitHub checks pending, unavailable, cancelled, or skipped", () => {
    const run = makeRun({ status: "running", currentStage: "failure_investigator" });
    const events: PersistedOrchestrationRunEvent[] = [
      makeEvent(1, "workflow_started", "input", "2026-12-23T10:00:00.000Z"),
      makeEvent(2, "stage_completed", "pr_monitor", "2026-12-23T10:01:00.000Z"),
    ];

    const pendingTimeline = deriveWorkflowTimeline(run, events, undefined, {
      prNumber: 42,
      ciChecks: [makeCheck(1, "e2e", "pending")],
    });
    expect(stageById(pendingTimeline, "github_ci").state).toBe("running");
    expect(stageById(pendingTimeline, "github_ci").badgeLabel).toBe("Pending");

    const unavailableTimeline = deriveWorkflowTimeline(run, events, undefined, {
      prNumber: 42,
      ciChecks: [],
    });
    expect(stageById(unavailableTimeline, "github_ci").state).toBe("pending");
    expect(stageById(unavailableTimeline, "github_ci").badgeLabel).toBe("Unavailable");

    const cancelledTimeline = deriveWorkflowTimeline(run, events, undefined, {
      prNumber: 42,
      ciChecks: [makeCheck(1, "build", "neutral", { conclusion: "cancelled" })],
    });
    expect(stageById(cancelledTimeline, "github_ci").state).toBe("skipped");
    expect(stageById(cancelledTimeline, "github_ci").badgeLabel).toBe("Cancelled");

    const skippedTimeline = deriveWorkflowTimeline(run, events, undefined, {
      prNumber: 42,
      ciChecks: [makeCheck(1, "docs", "neutral", { conclusion: "skipped" })],
    });
    expect(stageById(skippedTimeline, "github_ci").state).toBe("skipped");
    expect(stageById(skippedTimeline, "github_ci").badgeLabel).toBe("Skipped");
  });
});
