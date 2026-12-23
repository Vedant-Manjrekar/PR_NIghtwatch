import { describe, expect, it } from "vitest";
import type {
  NightlyReportRecord,
  NightlyReportSummary,
} from "@/db/repositories/nightly-reports";
import {
  buildReportBriefing,
  buildReportHistoryEntry,
  formatReportDate,
} from "@/lib/reports/presentation";

function emptySummary(): NightlyReportSummary {
  return {
    version: 1,
    repository: { owner: "owner", repo: "repo" },
    activity: {
      prsTracked: 0,
      prsWithMonitoringActivity: 0,
      newPrsDetected: 0,
      newFailuresDetected: 0,
      prsInvestigated: 0,
      fixesProposed: 0,
    },
    repairOutcomes: {
      fixesVerified: 0,
      fixesFailedVerification: 0,
      fixesInconclusive: 0,
      approvalsRequested: 0,
      fixesAwaitingApproval: 0,
      fixesPushed: 0,
      pushesRejected: 0,
      pushesFailed: 0,
      failedWorkflows: 0,
      interruptedWorkflows: 0,
    },
    humanIntervention: {
      approvalsRequested: 0,
      approvalsGranted: 0,
      approvalsRejected: 0,
      waitingForHumanDecision: 0,
      decisions: [],
      pendingNow: [],
    },
    reliability: {
      runnerJobsCreated: 0,
      runnerJobsSucceeded: 0,
      runnerJobsFailed: 0,
      runnerJobsExhausted: 0,
      runnerJobRetries: 0,
      runnerAvailability: null,
      recoveryEvents: {
        workflowInterrupted: 0,
        markedStale: 0,
        workflowResumed: 0,
      },
      monitoringRunFailures: 0,
      lastSystemError: null,
    },
    highlights: {
      pushedFixes: [],
      failedVerifications: [],
      failedWorkflows: [],
    },
  };
}

function makeReport(
  overrides: Partial<NightlyReportRecord> & {
    summaryOverrides?: (summary: NightlyReportSummary) => void;
  } = {}
): NightlyReportRecord {
  const summary = emptySummary();
  overrides.summaryOverrides?.(summary);
  const { summaryOverrides: _ignored, ...recordOverrides } = overrides;
  return {
    id: 1,
    reportDate: "2026-12-21",
    timezone: "America/New_York",
    periodStart: "2026-12-21T05:00:00.000Z",
    periodEnd: "2026-12-22T05:00:00.000Z",
    generatedAt: "2026-12-22T06:15:00.000Z",
    generationSource: "runner",
    summary,
    createdAt: "2026-12-22T06:15:00.000Z",
    ...recordOverrides,
  };
}

function cardValue(briefing: ReturnType<typeof buildReportBriefing>, key: string) {
  return briefing.cards.find((card) => card.key === key)?.value;
}

describe("nightly report briefing", () => {
  it("presents successful activity without inflating pushed fixes from verified ones", () => {
    const report = makeReport({
      summaryOverrides: (summary) => {
        summary.activity.prsWithMonitoringActivity = 7;
        summary.activity.newFailuresDetected = 4;
        summary.activity.fixesProposed = 3;
        summary.repairOutcomes.fixesVerified = 3;
        summary.repairOutcomes.fixesPushed = 2;
        summary.highlights.pushedFixes = [
          {
            prNumber: 12,
            prTitle: "Fix tests",
            workspaceId: "ws-1",
            omegaRunId: "run-1",
            originalHeadSha: "aaa",
            pushedCommitSha: "bbb",
            autonomous: false,
            approval: { decision: "approved", approvedBy: "dev", decidedAt: "2026-12-21T10:00:00.000Z" },
            pushedAt: "2026-12-21T10:05:00.000Z",
          },
          {
            prNumber: 15,
            prTitle: "Fix lint",
            workspaceId: "ws-2",
            omegaRunId: "run-2",
            originalHeadSha: "ccc",
            pushedCommitSha: "ddd",
            autonomous: true,
            approval: null,
            pushedAt: "2026-12-21T11:05:00.000Z",
          },
        ];
      },
    });

    const briefing = buildReportBriefing(report);
    expect(briefing.cards).toHaveLength(4);
    expect(cardValue(briefing, "pushed")).toBe(2);
    expect(cardValue(briefing, "verified")).toBe(3);
    expect(cardValue(briefing, "review")).toBe(0);
    expect(cardValue(briefing, "failures")).toBe(0);
    expect(briefing.attention).toEqual([]);

    expect(briefing.workCompleted.map((m) => [m.label, m.value])).toEqual([
      ["PRs monitored", 7],
      ["Issues identified", 4],
      ["Fixes attempted by Tirion", 3],
      ["Fixes that passed verification", 3],
      ["Fixes successfully pushed", 2],
    ]);
    expect(briefing.technical.workflowReferences.map((r) => r.omegaRunId)).toEqual([
      "run-1",
      "run-2",
    ]);
  });

  it("surfaces pending approvals as attention items and never as pushed repairs", () => {
    const report = makeReport({
      summaryOverrides: (summary) => {
        summary.repairOutcomes.fixesAwaitingApproval = 2;
        summary.humanIntervention.waitingForHumanDecision = 2;
        summary.humanIntervention.pendingNow = [
          {
            omegaRunId: "run-pending-1",
            prNumber: 42,
            prTitle: "Fix flaky test",
            waitingSince: "2026-12-21T14:00:00.000Z",
            verificationOverallStatus: "passed",
          },
          {
            omegaRunId: "run-pending-2",
            prNumber: null,
            prTitle: null,
            waitingSince: null,
            verificationOverallStatus: null,
          },
        ];
        summary.repairOutcomes.fixesVerified = 2;
      },
    });

    const briefing = buildReportBriefing(report);
    expect(cardValue(briefing, "review")).toBe(2);
    expect(cardValue(briefing, "pushed")).toBe(0);
    expect(briefing.attention).toHaveLength(2);
    expect(briefing.attention[0].category).toBe("Approval needed");
    expect(briefing.attention[0].title).toContain("PR #42");
    expect(briefing.attention[0].links.map((l) => l.href)).toContain("/approvals");
    expect(briefing.attention[0].links.map((l) => l.href)).toContain("/pull-requests/42");
    expect(briefing.attention[0].detail).toContain("approve or reject");
    expect(briefing.attention[1].links.map((l) => l.href)).toContain("/workflows/run-pending-2");
  });

  it("keeps failed workflows visible with plain-English detail and workflow links", () => {
    const report = makeReport({
      summaryOverrides: (summary) => {
        summary.repairOutcomes.failedWorkflows = 2;
        summary.highlights.failedWorkflows = [
          {
            omegaRunId: "run-fail-1",
            prNumber: 51,
            prTitle: "Broken build",
            lastErrorCode: "WORKFLOW_ERROR",
            lastErrorMessage: "Runner lost the workspace lease.",
            settledAt: "2026-12-21T22:00:00.000Z",
          },
          {
            omegaRunId: "run-fail-2",
            prNumber: null,
            prTitle: null,
            lastErrorCode: null,
            lastErrorMessage: null,
            settledAt: "2026-12-21T23:00:00.000Z",
          },
        ];
      },
    });

    const briefing = buildReportBriefing(report);
    expect(cardValue(briefing, "failures")).toBe(2);
    const failures = briefing.attention.filter((i) => i.category === "Workflow failed");
    expect(failures).toHaveLength(2);
    expect(failures[0].tone).toBe("danger");
    expect(failures[0].detail).toContain("Runner lost the workspace lease.");
    expect(failures[0].links.map((l) => l.href)).toContain("/workflows/run-fail-1");
    expect(failures[1].title).toBe("A workflow failed");
  });

  it("shows a positive empty state for a zero-activity report", () => {
    const briefing = buildReportBriefing(makeReport());
    expect(briefing.attention).toEqual([]);
    expect(briefing.cards.every((c) => c.value === 0)).toBe(true);
    expect(briefing.workCompleted.every((m) => m.value === 0)).toBe(true);
    expect(briefing.technical.reconciliation).toEqual([]);
    expect(briefing.technical.workflowReferences).toEqual([]);
  });

  it("treats approval decisions separately from successful pushes", () => {
    const report = makeReport({
      summaryOverrides: (summary) => {
        summary.humanIntervention.approvalsGranted = 1;
        summary.humanIntervention.approvalsRejected = 1;
        summary.humanIntervention.decisions = [
          {
            approvalRecordId: 10,
            omegaRunId: "run-approved-no-push",
            prNumber: 60,
            prTitle: "CI fix",
            decision: "approved",
            approvedBy: "dev",
            reason: null,
            decidedAt: "2026-12-21T10:00:00.000Z",
            headSha: "sha",
            runStatus: "waiting_approval",
            verificationOverallStatus: "passed",
            pushOutcome: null,
          },
          {
            approvalRecordId: 11,
            omegaRunId: "run-push-failed",
            prNumber: 61,
            prTitle: "Lint fix",
            decision: "approved",
            approvedBy: "dev",
            reason: null,
            decidedAt: "2026-12-21T11:00:00.000Z",
            headSha: "sha",
            runStatus: "failed",
            verificationOverallStatus: "passed",
            pushOutcome: {
              status: "failed",
              pushedCommitSha: null,
              errorMessage: "GitHub rejected the push.",
              autonomous: false,
              createdAt: "2026-12-21T11:01:00.000Z",
            },
          },
          {
            approvalRecordId: 12,
            omegaRunId: "run-rejected",
            prNumber: 62,
            prTitle: "Risky change",
            decision: "rejected",
            approvedBy: "dev",
            reason: "Too broad.",
            decidedAt: "2026-12-21T12:00:00.000Z",
            headSha: "sha",
            runStatus: "failed",
            verificationOverallStatus: "passed",
            pushOutcome: null,
          },
        ];
      },
    });

    const briefing = buildReportBriefing(report);
    expect(cardValue(briefing, "pushed")).toBe(0);
    expect(briefing.technical.approvalsGranted).toBe(1);
    expect(briefing.technical.approvalsRejected).toBe(1);
    expect(briefing.attention.map((i) => i.title)).toEqual([
      "Approved fix for PR #60 was not pushed",
      "Approved fix for PR #61 was not pushed",
      "A proposed fix for PR #62 was rejected",
    ]);
    expect(briefing.attention[1].detail).toContain("GitHub rejected the push.");
    expect(briefing.attention[2].detail).toContain("Too broad.");
  });

  it("maps multiple historical reports independently and preserves time fields", () => {
    const first = makeReport({ id: 7, reportDate: "2026-12-20" });
    first.summary.repairOutcomes.fixesPushed = 4;
    first.summary.repairOutcomes.fixesVerified = 5;
    first.summary.repairOutcomes.fixesAwaitingApproval = 1;
    first.summary.repairOutcomes.failedWorkflows = 2;

    const second = makeReport({
      id: 8,
      reportDate: "2026-12-21",
      generationSource: "manual",
      periodStart: "2026-12-21T05:00:00.000Z",
      periodEnd: "2026-12-22T05:00:00.000Z",
      generatedAt: "2026-12-22T07:30:00.000Z",
    });
    second.summary.repairOutcomes.fixesPushed = 0;
    second.summary.repairOutcomes.failedWorkflows = 1;

    const a = buildReportHistoryEntry(first);
    const b = buildReportHistoryEntry(second);
    expect(a).toEqual({
      id: 7,
      reportDate: "2026-12-20",
      reportDateLabel: "Sun, Dec 20, 2026",
      fixesPushed: 4,
      fixesVerified: 5,
      itemsAwaitingApproval: 1,
      workflowFailures: 2,
    });
    expect(b.fixesPushed).toBe(0);
    expect(b.workflowFailures).toBe(1);

    const technical = buildReportBriefing(second).technical;
    expect(technical.periodStart).toBe("2026-12-21T05:00:00.000Z");
    expect(technical.periodEnd).toBe("2026-12-22T05:00:00.000Z");
    expect(technical.generatedAt).toBe("2026-12-22T07:30:00.000Z");
    expect(technical.generationSource).toBe("manual");
    expect(technical.timezone).toBe("America/New_York");
    expect(formatReportDate("2026-12-21")).toBe("Mon, Dec 21, 2026");
  });

  it("handles missing optional metadata without fabricating values", () => {
    const report = makeReport({
      summary: { version: 1 } as NightlyReportSummary,
      timezone: "",
      periodStart: null as unknown as string,
      generatedAt: "",
      generationSource: "" as unknown as NightlyReportRecord["generationSource"],
    });

    const briefing = buildReportBriefing(report);
    expect(cardValue(briefing, "pushed")).toBeNull();
    expect(cardValue(briefing, "failures")).toBeNull();
    expect(briefing.attention).toEqual([]);
    expect(briefing.workCompleted).toEqual([]);
    expect(briefing.technical.periodStart).toBeNull();
    expect(briefing.technical.timezone).toBeNull();
    expect(briefing.technical.reconciliation).toEqual([]);
    expect(briefing.technical.workflowReferences).toEqual([]);
    expect(buildReportHistoryEntry(report).fixesPushed).toBe(0);
  });

  it("includes reconciliation events and execution references when available", () => {
    const report = makeReport({
      summaryOverrides: (summary) => {
        summary.repairOutcomes.interruptedWorkflows = 1;
        summary.reliability.recoveryEvents.workflowResumed = 1;
        summary.reliability.lastSystemError = {
          message: "Runner lease expired",
          source: "runner_jobs",
          at: "2026-12-21T20:00:00.000Z",
        };
        summary.highlights.pushedFixes = [
          {
            prNumber: 99,
            prTitle: "Fix",
            workspaceId: "ws-99",
            omegaRunId: "run-99",
            originalHeadSha: "old",
            pushedCommitSha: "newsha",
            autonomous: false,
            approval: null,
            pushedAt: "2026-12-21T21:00:00.000Z",
          },
        ];
      },
    });

    const briefing = buildReportBriefing(report);
    expect(briefing.technical.reconciliation.join("\n")).toContain("interrupted or stale workflow");
    expect(briefing.technical.reconciliation.join("\n")).toContain("workflow_resumed event");
    expect(briefing.technical.reconciliation.join("\n")).toContain("Runner lease expired");
    expect(briefing.technical.workflowReferences[0]).toMatchObject({
      omegaRunId: "run-99",
      workspaceId: "ws-99",
      commitSha: "newsha",
    });
    expect(briefing.attention.some((i) => i.category === "Workflow interrupted")).toBe(true);
    expect(briefing.attention.some((i) => i.category === "Monitoring issue")).toBe(true);
  });
});
