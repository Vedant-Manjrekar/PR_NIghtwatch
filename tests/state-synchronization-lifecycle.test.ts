import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "@/db/client";
import { OrchestrationRunsRepository } from "@/db/repositories/orchestration-runs";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { PushIntentsRepository } from "@/db/repositories/push-intents";
import { PushRecordsRepository } from "@/db/repositories/push-records";
import {
  countPendingApprovals,
  getApprovalDecisionHistory,
  getLatestCanonicalRunForPrs,
  getOrchestrationRunDetail,
  getOverviewMetrics,
  getPendingApprovals,
  getPullRequestDetailForDashboard,
  getPushExecutionsForPr,
  listOrchestrationRuns,
  listPullRequestsForDashboard,
} from "@/lib/dashboard/data";
import { deriveCanonicalRunState } from "@/lib/dashboard/lifecycle";
import { buildPrStatusCardViewModel } from "@/lib/dashboard/pr-detail-view";
import { reconcileOrchestrationRuns } from "@/lib/recovery/reconciliation";
import { generateNightlyReport } from "@/lib/reports/nightly-report";
import {
  resumePrNightwatchWorkflow,
  runPrNightwatchWorkflow,
} from "../omega/run";

const PR_NUMBER = 42;
const HEAD_SHA = "head-sha-42";
const PUSHED_SHA = "pushed-sha-99";
const WORKSPACE_ID = "pr-42-f0-ws-1";

function seedPr(db: Database.Database): void {
  const prs = new PullRequestsRepository(db);
  prs.upsert({
    githubPrId: 4200,
    prNumber: PR_NUMBER,
    owner: "acme",
    repo: "nightwatch-demo",
    title: "Fix flaky CI check",
    description: null,
    state: "open",
    author: "dev",
    authorAvatarUrl: null,
    headBranch: "fix/flaky-ci",
    baseBranch: "main",
    headSha: HEAD_SHA,
    url: "https://github.com/acme/nightwatch-demo/pull/42",
    createdAt: "2026-12-23T08:00:00.000Z",
    updatedAt: "2026-12-23T08:05:00.000Z",
    syncedAt: "2026-12-23T08:05:00.000Z",
  });
}

function createFetchFixture(
  db: Database.Database,
  options: {
    pushBehavior?: "succeed" | "fail";
  } = {}
) {
  const calledPaths: string[] = [];
  const pushRecords = new PushRecordsRepository(db);
  const pushBehavior = options.pushBehavior ?? "succeed";

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    calledPaths.push(url.pathname);
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};

    if (url.pathname === "/api/agents/pr-monitor/run") {
      return new Response(
        JSON.stringify({
          agent: "pr-monitor",
          prNumber: PR_NUMBER,
          pullRequests: [
            {
              prNumber: PR_NUMBER,
              headBranch: "fix/flaky-ci",
              baseBranch: "main",
              headSha: HEAD_SHA,
            },
          ],
          failingChecks: [{ name: "ci/test", conclusion: "failure" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/api/agents/failure-investigator/run") {
      return new Response(
        JSON.stringify({
          agent: "failure-investigator",
          prNumber: PR_NUMBER,
          headSha: HEAD_SHA,
          investigation: {
            rootCause: "Off-by-one check",
            findings: [{ title: "Fix assertion", file: "src/index.ts", confidence: "high" }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/api/agents/coding-worker/run") {
      return new Response(
        JSON.stringify({
          agent: "coding-worker",
          status: "completed",
          prNumber: PR_NUMBER,
          workspaceId: WORKSPACE_ID,
          headBranch: "fix/flaky-ci",
          baseBranch: "main",
          originalHeadSha: HEAD_SHA,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/api/agents/verification/run") {
      return new Response(
        JSON.stringify({
          agent: "verification",
          prNumber: PR_NUMBER,
          workspaceId: WORKSPACE_ID,
          headBranch: "fix/flaky-ci",
          baseBranch: "main",
          headSha: HEAD_SHA,
          overallStatus: "passed",
          modifiedFiles: ["src/index.ts"],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/api/agents/quality-gate/run") {
      return new Response(
        JSON.stringify({
          prNumber: PR_NUMBER,
          expectedHeadSha: HEAD_SHA,
          passed: true,
          gateStatus: "passed",
          status: "passed",
          reason: "Quality gate passed",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/api/agents/github-push/run") {
      const omegaRunId = String(body.omegaRunId ?? "");
      const approvalId = String(body.approvalId ?? "github-push-approval");
      const approval = pushRecords.findApprovalByRunAndId(omegaRunId, approvalId);

      if (pushBehavior === "fail") {
        pushRecords.recordExecution({
          prNumber: PR_NUMBER,
          workspaceId: WORKSPACE_ID,
          omegaRunId,
          approvalRecordId: approval?.id ?? null,
          headBranch: "fix/flaky-ci",
          baseBranch: "main",
          originalHeadSha: HEAD_SHA,
          status: "failed",
          autonomous: false,
          errorMessage: "Simulated remote push failure",
          modifiedFiles: ["src/index.ts"],
        });
        return new Response(
          JSON.stringify({ error: { message: "Simulated remote push failure" } }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }

      const exec = pushRecords.recordExecution({
        prNumber: PR_NUMBER,
        workspaceId: WORKSPACE_ID,
        omegaRunId,
        approvalRecordId: approval?.id ?? null,
        headBranch: "fix/flaky-ci",
        baseBranch: "main",
        originalHeadSha: HEAD_SHA,
        pushedCommitSha: PUSHED_SHA,
        status: "pushed",
        autonomous: false,
        commitMessage: "fix(pr-42): apply verified Nightwatch fix",
        modifiedFiles: ["src/index.ts"],
        intentKey: `intent:${omegaRunId}`,
        createdAt: "2026-12-23T09:10:00.000Z",
      });

      return new Response(
        JSON.stringify({
          agent: "github-push",
          status: "completed",
          prNumber: PR_NUMBER,
          workspaceId: WORKSPACE_ID,
          headBranch: "fix/flaky-ci",
          baseBranch: "main",
          originalHeadSha: HEAD_SHA,
          pushedCommitSha: PUSHED_SHA,
          executionRecordId: exec.id,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response("Not found", { status: 404 });
  });

  return { calledPaths, fetchImpl };
}

describe("Cross-application state synchronization lifecycle", () => {
  let tempDir: string;
  let dbPath: string;
  let runStorePath: string;
  let db: Database.Database;
  let prevDbEnv: string | undefined;
  let prevOmegaHome: string | undefined;

  beforeEach(() => {
    prevDbEnv = process.env.DATABASE_PATH;
    prevOmegaHome = process.env.OMEGA_HOME;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nw-sync-"));
    dbPath = path.join(tempDir, "test.db");
    runStorePath = path.join(tempDir, "workflow-runs.json");
    process.env.DATABASE_PATH = dbPath;
    process.env.OMEGA_HOME = tempDir;
    closeDb();
    db = getDb(dbPath);
    seedPr(db);
  });

  afterEach(() => {
    closeDb();
    if (prevDbEnv === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbEnv;
    }
    if (prevOmegaHome === undefined) {
      delete process.env.OMEGA_HOME;
    } else {
      process.env.OMEGA_HOME = prevOmegaHome;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("1-4, 9-11: full lifecycle from pending approval to pushed fix synchronizes all sections and nightly reports", async () => {
    const { fetchImpl } = createFetchFixture(db, { pushBehavior: "succeed" });

    const paused = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db,
    });
    expect(paused.status).toBe("waiting");

    // 1. Pending approval displays an actionable decision
    const pendingBefore = getPendingApprovals();
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0].run.omegaRunId).toBe(paused.runId);
    expect(pendingBefore[0].canonical.state).toBe("awaiting_approval");
    expect(pendingBefore[0].canonical.canApprove).toBe(true);
    expect(pendingBefore[0].canonical.canReject).toBe(true);
    expect(countPendingApprovals(db)).toBe(1);
    expect(getOverviewMetrics().pendingApprovals).toBe(1);

    // Approve & push
    const resumed = await resumePrNightwatchWorkflow({
      runId: paused.runId,
      approved: true,
      approvedBy: "dashboard-operator",
      reason: "Looks good",
      fetchImpl,
      runStorePath,
      db,
    });
    expect(resumed.status).toBe("succeeded");

    // 2 & 3. Approval followed by successful push removes pending approval & push button
    expect(getPendingApprovals()).toHaveLength(0);
    expect(countPendingApprovals(db)).toBe(0);
    expect(getOverviewMetrics().pendingApprovals).toBe(0);
    expect(getOverviewMetrics().successfulRepairs).toBe(1);

    const history = getApprovalDecisionHistory(10);
    expect(history).toHaveLength(1);
    expect(history[0].approval.decision).toBe("approved");
    expect(history[0].pushOutcome?.status).toBe("pushed");
    expect(history[0].pushOutcome?.pushedCommitSha).toBe(PUSHED_SHA);

    // 4. Workflow no longer displays waiting for approval after push
    const runs = listOrchestrationRuns({ prNumber: PR_NUMBER });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("succeeded");
    expect(runs[0].canonical.state).toBe("fix_pushed");
    expect(runs[0].canonical.isWaitingForApproval).toBe(false);
    expect(runs[0].canonical.canApprove).toBe(false);
    expect(runs[0].canonical.canPush).toBe(false);
    expect(runs[0].canonical.pushedCommitSha).toBe(PUSHED_SHA);
    expect(runs[0].canonical.pushedAt).toBe("2026-12-23T09:10:00.000Z");
    expect(runs[0].canonical.effectiveStage).toBe("github_push");

    const detail = getOrchestrationRunDetail(paused.runId);
    expect(detail?.canonical.state).toBe("fix_pushed");
    const pushStage = detail?.timeline.find((s) => s.id === "github_push");
    const approvalStage = detail?.timeline.find((s) => s.id === "push_approval");
    expect(approvalStage?.state).toBe("completed");
    expect(pushStage?.state).toBe("completed");

    // 9. PR remains open after fix push until actually merged or closed
    const openPrs = listPullRequestsForDashboard({ state: "open" });
    expect(openPrs.map((p) => p.prNumber)).toContain(PR_NUMBER);
    const prDetail = getPullRequestDetailForDashboard(PR_NUMBER);
    expect(prDetail?.state).toBe("open");

    // 10. All dashboard sections agree on the same push outcome
    const latestByPr = getLatestCanonicalRunForPrs([PR_NUMBER], db);
    expect(latestByPr.get(PR_NUMBER)?.canonical.state).toBe("fix_pushed");
    const statusCard = buildPrStatusCardViewModel({
      currentHeadSha: HEAD_SHA,
      ciOverallStatus: "SUCCESS",
      orchestrationRuns: runs,
      pushApprovals: [history[0].approval],
      pushExecutions: getPushExecutionsForPr(PR_NUMBER),
    });
    expect(statusCard.canonicalState).toBe("fix_pushed");
    expect(statusCard.pushStatus).toBe("completed");
    expect(statusCard.pushedCommitSha).toBe(PUSHED_SHA);
    expect(statusCard.approvalStatus).toBe("approved");

    // 11. Nightly reports count pushed fixes accurately
    const { record: report } = generateNightlyReport({
      db,
      reportDate: "2026-12-23",
    });
    expect(report.summary.repairOutcomes.fixesPushed).toBe(1);
    expect(report.summary.repairOutcomes.fixesAwaitingApproval).toBe(0);
    expect(report.summary.humanIntervention.approvalsGranted).toBe(1);
    expect(report.summary.humanIntervention.pendingNow).toHaveLength(0);
    expect(report.summary.highlights.pushedFixes).toHaveLength(1);
    expect(report.summary.highlights.pushedFixes[0].pushedCommitSha).toBe(PUSHED_SHA);
  });

  it("5. rejected approval never pushes and exposes rejected state", async () => {
    const { calledPaths, fetchImpl } = createFetchFixture(db);
    const paused = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db,
    });

    const rejected = await resumePrNightwatchWorkflow({
      runId: paused.runId,
      approved: false,
      approvedBy: "dashboard-operator",
      reason: "Do not push",
      fetchImpl,
      runStorePath,
      db,
    });

    expect(rejected.status).toBe("failed");
    expect(calledPaths).not.toContain("/api/agents/github-push/run");
    expect(getPendingApprovals()).toHaveLength(0);

    const detail = getOrchestrationRunDetail(paused.runId);
    expect(detail?.canonical.state).toBe("rejected");
    expect(detail?.canonical.canApprove).toBe(false);
    expect(detail?.canonical.canPush).toBe(false);
  });

  it("6. failed push does not appear successful in dashboard or nightly reports", async () => {
    const { fetchImpl } = createFetchFixture(db, { pushBehavior: "fail" });
    const paused = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db,
    });

    const failed = await resumePrNightwatchWorkflow({
      runId: paused.runId,
      approved: true,
      approvedBy: "dashboard-operator",
      fetchImpl,
      runStorePath,
      db,
    });
    expect(failed.status).toBe("failed");

    expect(getPendingApprovals()).toHaveLength(0);
    const detail = getOrchestrationRunDetail(paused.runId);
    expect(detail?.canonical.state).toBe("push_failed");
    expect(detail?.canonical.canApprove).toBe(false);
    expect(detail?.canonical.pushedCommitSha).toBeNull();

    const { record: report } = generateNightlyReport({
      db,
      reportDate: new Date().toISOString().slice(0, 10),
    });
    expect(report.summary.repairOutcomes.fixesPushed).toBe(0);
    expect(report.summary.repairOutcomes.pushesFailed).toBe(1);
    expect(report.summary.highlights.pushedFixes).toHaveLength(0);
  });

  it("7. duplicate approval/push requests are rejected safely without re-pushing or overwriting audit", async () => {
    const { calledPaths, fetchImpl } = createFetchFixture(db, { pushBehavior: "succeed" });
    const paused = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db,
    });

    await resumePrNightwatchWorkflow({
      runId: paused.runId,
      approved: true,
      approvedBy: "operator-1",
      fetchImpl,
      runStorePath,
      db,
    });

    const pushCallsAfterFirst = calledPaths.filter(
      (p) => p === "/api/agents/github-push/run"
    ).length;
    expect(pushCallsAfterFirst).toBe(1);

    await expect(
      resumePrNightwatchWorkflow({
        runId: paused.runId,
        approved: true,
        approvedBy: "operator-2",
        fetchImpl,
        runStorePath,
        db,
      })
    ).rejects.toThrow(/already completed|already been pushed/i);

    const pushCallsAfterDuplicate = calledPaths.filter(
      (p) => p === "/api/agents/github-push/run"
    ).length;
    expect(pushCallsAfterDuplicate).toBe(1);

    const history = getApprovalDecisionHistory(10);
    expect(history[0].approval.approvedBy).toBe("operator-1");
  });

  it("8. interrupted workflow stuck at waiting_approval after successful external push reconciles without pushing twice", async () => {
    const { calledPaths, fetchImpl } = createFetchFixture(db, { pushBehavior: "succeed" });
    const paused = await runPrNightwatchWorkflow({
      prNumber: PR_NUMBER,
      fetchImpl,
      runStorePath,
      db,
    });

    // Simulate a crash where push_approvals + push_executions(pushed) persisted,
    // but orchestration_runs stayed stuck at waiting_approval / push_approval.
    const pushRecords = new PushRecordsRepository(db);
    const approval = pushRecords.recordApproval({
      omegaRunId: paused.runId,
      approvalId: "github-push-approval",
      prNumber: PR_NUMBER,
      workspaceId: WORKSPACE_ID,
      headBranch: "fix/flaky-ci",
      baseBranch: "main",
      headSha: HEAD_SHA,
      decision: "approved",
      approvedBy: "dashboard-operator",
    });
    pushRecords.recordExecution({
      prNumber: PR_NUMBER,
      workspaceId: WORKSPACE_ID,
      omegaRunId: paused.runId,
      approvalRecordId: approval.id,
      headBranch: "fix/flaky-ci",
      baseBranch: "main",
      originalHeadSha: HEAD_SHA,
      pushedCommitSha: PUSHED_SHA,
      status: "pushed",
      autonomous: false,
      modifiedFiles: ["src/index.ts"],
      intentKey: `intent:${paused.runId}`,
      createdAt: "2026-12-23T09:10:00.000Z",
    });

    // Even before reconciliation runs, dashboard & approvals must not treat it as pending!
    expect(getPendingApprovals()).toHaveLength(0);
    expect(countPendingApprovals(db)).toBe(0);
    expect(getOrchestrationRunDetail(paused.runId)?.canonical.state).toBe("fix_pushed");

    // Reconcile in write mode -> finalizes orchestration_runs without pushing again
    const report = await reconcileOrchestrationRuns({
      db,
      mode: "write",
      storePath: runStorePath,
    });
    expect(report.errors).toHaveLength(0);
    expect(report.counts.resolve_push_intent).toBe(1);

    const runsRepo = new OrchestrationRunsRepository(db);
    const reconciled = runsRepo.findByOmegaRunId(paused.runId);
    expect(reconciled?.status).toBe("succeeded");
    expect(reconciled?.currentStage).toBe("github_push");
    expect(reconciled?.approvalDecision).toBe("approved");
    expect(calledPaths.filter((p) => p === "/api/agents/github-push/run")).toHaveLength(0);
  });

  it("canonical state handles stale and pushing states cleanly", () => {
    const runsRepo = new OrchestrationRunsRepository(db);
    const run = runsRepo.createIfMissing({
      omegaRunId: "run-stale-test",
      prNumber: PR_NUMBER,
      status: "stale",
      currentStage: "push_approval",
      now: "2026-12-23T10:00:00.000Z",
    });
    const staleState = deriveCanonicalRunState({ run });
    expect(staleState.state).toBe("stale");
    expect(staleState.canApprove).toBe(false);
    expect(staleState.canPush).toBe(false);

    const pushIntents = new PushIntentsRepository(db);
    const runningRun = runsRepo.createIfMissing({
      omegaRunId: "run-pushing-test",
      prNumber: PR_NUMBER,
      status: "running",
      currentStage: "github_push",
      now: "2026-12-23T10:05:00.000Z",
    });
    runsRepo.recordEvent({
      omegaRunId: "run-pushing-test",
      eventType: "approval_granted",
      approvalDecision: "approved",
      currentStage: "github_push",
      now: "2026-12-23T10:05:00.000Z",
    });
    const intent = pushIntents.createIfMissing({
      intentKey: "intent-pushing",
      omegaRunId: "run-pushing-test",
      prNumber: PR_NUMBER,
      workspaceId: WORKSPACE_ID,
      headBranch: "fix/flaky-ci",
      baseBranch: "main",
      originalHeadSha: HEAD_SHA,
      modifiedFiles: ["src/index.ts"],
      autonomous: false,
      now: "2026-12-23T10:05:00.000Z",
    });
    const pushingState = deriveCanonicalRunState({
      run: runningRun,
      intents: [intent],
    });
    expect(pushingState.state).toBe("pushing");
    expect(pushingState.canApprove).toBe(false);
    expect(pushingState.canPush).toBe(false);
  });
});
