import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { WorkflowRunRecord } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { initializeSchema } from "@/db/schema";
import { OrchestrationRunsRepository } from "@/db/repositories/orchestration-runs";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { PushRecordsRepository } from "@/db/repositories/push-records";
import { PushIntentsRepository } from "@/db/repositories/push-intents";
import { CiChecksRepository } from "@/db/repositories/ci-checks";
import { VerificationsRepository } from "@/db/repositories/verifications";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import {
  getApprovalDecisionHistory,
  getPendingApprovalsWithEvidence,
} from "@/lib/dashboard/data";
import { reconcileOrchestrationRuns } from "@/lib/recovery/reconciliation";
import {
  createInitialExpandedState,
  isRunExpanded,
  toggleRunExpanded,
} from "@/lib/dashboard/approval-card-state";

const NOW = "2026-12-23T12:00:00.000Z";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createDbAndWorkspaces() {
  const db = new Database(":memory:");
  initializeSchema(db);
  const workspacesDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-approval-queue-"));
  tempDirs.push(workspacesDir);
  return { db, workspacesDir };
}

function seedPr(db: Database.Database, prNumber: number, headSha: string, state: "open" | "closed" = "open") {
  new PullRequestsRepository(db).upsert({
    githubPrId: 1000 + prNumber,
    prNumber,
    owner: "acme",
    repo: "demo-api",
    title: `PR #${prNumber} fix`,
    description: "Test PR",
    author: "dev",
    authorAvatarUrl: null,
    headBranch: `fix/pr-${prNumber}`,
    baseBranch: "main",
    headSha,
    url: `https://github.com/acme/demo-api/pull/${prNumber}`,
    state,
    createdAt: NOW,
    updatedAt: NOW,
    syncedAt: NOW,
  });
}

function seedEvidence(
  db: Database.Database,
  workspacesDir: string,
  prNumber: number,
  headSha: string,
  workspaceId: string
) {
  fs.mkdirSync(path.join(workspacesDir, workspaceId), { recursive: true });
  new InvestigationsRepository(db).saveReport(
    {
      agent: "failure-investigator",
      status: "completed",
      prNumber,
      provider: "gemini",
      evidenceSummary: {
        ciStatus: "failing",
        failedChecksCount: 1,
        passedChecksCount: 0,
        changedFilesCount: 1,
        diffTruncated: false,
        workflowRunsCount: 1,
        availableLogsRunsCount: 1,
        logsTruncated: false,
      },
      investigation: {
        ciStatus: "failing",
        rootCause: `Root cause for PR #${prNumber}`,
        findings: [
          {
            title: "Bug found",
            severity: "high",
            category: "bug",
            findingType: "confirmed",
            file: "src/index.ts",
            line: 10,
            evidence: "broken check",
            explanation: "fails test",
            suggestedFix: "fix check",
            confidence: "high",
          },
        ],
        suggestedFixSummary: "Apply surgical fix",
      },
      timestamp: NOW,
    },
    headSha
  );

  new VerificationsRepository(db).saveReport({
    agent: "verification",
    overallStatus: "passed",
    prNumber,
    workspaceId,
    originalHeadSha: headSha,
    modifiedFiles: ["src/index.ts"],
    diffSummary: "1 file changed",
    dependencyInstall: {
      status: "passed",
      packageManager: "npm",
      command: "npm ci",
      exitCode: 0,
      durationMs: 300,
      stdout: "",
      stderr: "",
      truncated: false,
      errorMessage: null,
    },
    testResult: {
      status: "passed",
      command: "npm test",
      exitCode: 0,
      durationMs: 1200,
      passedCount: 12,
      failedCount: 0,
      totalCount: 12,
      stdout: "",
      stderr: "",
      truncated: false,
      errorMessage: null,
    },
    lintResult: {
      status: "passed",
      command: "npm run lint",
      exitCode: 0,
      durationMs: 500,
      stdout: "",
      stderr: "",
      truncated: false,
      errorMessage: null,
    },
    fixValidation: {
      status: "validated",
      findingIndex: 0,
      findingTitle: "Bug found",
      targetFile: "src/index.ts",
      targetFileModified: true,
      modifiedFiles: ["src/index.ts"],
      unrelatedFiles: [],
      evidenceAddressed: true,
      notes: [],
    },
    executionErrors: [],
    securityLimitations: [],
    timestamp: NOW,
  });

  new CiChecksRepository(db).replaceForPrCommit(prNumber, headSha, [
    {
      prNumber,
      githubCheckId: 9000 + prNumber,
      headSha,
      name: "SonarCloud Code Analysis",
      appName: "SonarQubeCloud",
      appSlug: "sonarqubecloud",
      checkKind: "sonarqube",
      status: "completed",
      conclusion: "success",
      normalizedStatus: "passing",
      detailsUrl: `https://sonarcloud.io/pr/${prNumber}`,
      startedAt: NOW,
      completedAt: NOW,
      syncedAt: NOW,
    },
  ]);
}

function makeOmegaWaitingRun(
  runId: string,
  prNumber: number,
  workspaceId: string,
  headSha: string,
  status: "waiting" | "succeeded" | "failed" = "waiting"
): WorkflowRunRecord {
  return {
    id: runId,
    workflowId: "pr-nightwatch-orchestration",
    status,
    startedAt: NOW,
    updatedAt: NOW,
    endedAt: status === "waiting" ? "" : NOW,
    input: { input: { prNumber, findingIndex: 0 } },
    run: {
      steps: [
        {
          nodeId: "coding_worker",
          status: "succeeded",
          output: { content: { workspaceId, originalHeadSha: headSha } },
        },
        {
          nodeId: "verification",
          status: "succeeded",
          output: {
            content: {
              overallStatus: "passed",
              workspaceId,
              originalHeadSha: headSha,
              modifiedFiles: ["src/index.ts"],
              testResult: { status: "passed", passedCount: 12, failedCount: 0, totalCount: 12, durationMs: 1200 },
              lintResult: { status: "passed" },
            },
          },
        },
        {
          nodeId: "sonarqube_gate",
          status: "succeeded",
          output: {
            content: {
              headSha,
              passed: true,
              gateStatus: "passed",
              checkName: "SonarCloud Code Analysis",
              conclusion: "success",
            },
          },
        },
        {
          nodeId: "push_approval",
          status: status === "waiting" ? "waiting" : "succeeded",
          output: { waiting: { approvalId: "github-push-approval" } },
        },
      ],
    },
  } as unknown as WorkflowRunRecord;
}

describe("Approval queue cleanup and collapsible UI", () => {
  it("1-8: filters out pushed, completed, rejected, approved+pushed, and stale runs while keeping genuine pending approvals and history", async () => {
    const { db, workspacesDir } = createDbAndWorkspaces();
    const runsRepo = new OrchestrationRunsRepository(db);
    const pushRecords = new PushRecordsRepository(db);
    const pushIntents = new PushIntentsRepository(db);

    const shaPr1New = "1111111111111111111111111111111111111111";
    const shaPr1Old = "0000000000000000000000000000000000000000";
    const shaPr2 = "2222222222222222222222222222222222222222";
    const shaPr5 = "5555555555555555555555555555555555555555";

    seedPr(db, 1, shaPr1New);
    seedPr(db, 2, shaPr2);
    seedPr(db, 5, shaPr5);

    // PR #1 Run A: stale verified SHA (superseded by shaPr1New)
    runsRepo.createIfMissing({
      omegaRunId: "run-pr1-stale",
      prNumber: 1,
      status: "waiting_approval",
      omegaStatus: "waiting",
      currentStage: "push_approval",
      approvalId: "github-push-approval",
      now: NOW,
    });

    // PR #1 Run B: approved and pushed
    runsRepo.createIfMissing({
      omegaRunId: "run-pr1-pushed",
      prNumber: 1,
      status: "waiting_approval",
      omegaStatus: "waiting",
      currentStage: "push_approval",
      approvalId: "github-push-approval",
      now: NOW,
    });
    const pr1Approval = pushRecords.recordApproval({
      omegaRunId: "run-pr1-pushed",
      approvalId: "github-push-approval",
      prNumber: 1,
      workspaceId: "ws-pr1-pushed",
      headBranch: "fix/pr-1",
      baseBranch: "main",
      headSha: shaPr1Old,
      decision: "approved",
      approvedBy: "operator",
      reason: "LGTM",
    });
    pushRecords.recordExecution({
      prNumber: 1,
      workspaceId: "ws-pr1-pushed",
      omegaRunId: "run-pr1-pushed",
      approvalRecordId: pr1Approval.id,
      headBranch: "fix/pr-1",
      baseBranch: "main",
      originalHeadSha: shaPr1Old,
      pushedCommitSha: shaPr1New,
      status: "pushed",
      autonomous: false,
      commitMessage: "fix(pr-1)",
      modifiedFiles: ["src/index.ts"],
      errorMessage: null,
    });

    // PR #2 Run C: completed workflow in Omega
    runsRepo.createIfMissing({
      omegaRunId: "run-pr2-completed",
      prNumber: 2,
      status: "waiting_approval",
      omegaStatus: "waiting",
      currentStage: "push_approval",
      approvalId: "github-push-approval",
      now: NOW,
    });

    // PR #2 Run D: rejected approval
    runsRepo.createIfMissing({
      omegaRunId: "run-pr2-rejected",
      prNumber: 2,
      status: "waiting_approval",
      omegaStatus: "waiting",
      currentStage: "push_approval",
      approvalId: "github-push-approval",
      now: NOW,
    });
    pushRecords.recordApproval({
      omegaRunId: "run-pr2-rejected",
      approvalId: "github-push-approval",
      prNumber: 2,
      workspaceId: "ws-pr2-rejected",
      headBranch: "fix/pr-2",
      baseBranch: "main",
      headSha: shaPr2,
      decision: "rejected",
      approvedBy: "operator",
      reason: "Needs rework",
    });

    // PR #2 Run E: push intent already pushed
    runsRepo.createIfMissing({
      omegaRunId: "run-pr2-intent-pushed",
      prNumber: 2,
      status: "waiting_approval",
      omegaStatus: "waiting",
      currentStage: "push_approval",
      approvalId: "github-push-approval",
      now: NOW,
    });
    pushIntents.createIfMissing({
      intentKey: "intent-pr2",
      omegaRunId: "run-pr2-intent-pushed",
      approvalId: "github-push-approval",
      approvalRecordId: null,
      prNumber: 2,
      workspaceId: "ws-pr2-intent",
      headBranch: "fix/pr-2",
      baseBranch: "main",
      originalHeadSha: shaPr2,
      commitMessage: "fix(pr-2)",
      modifiedFiles: ["src/index.ts"],
      autonomous: false,
      now: NOW,
    });
    pushIntents.recordLocalCommit("intent-pr2", "3333333333333333333333333333333333333333");
    pushIntents.markPushed({
      intentKey: "intent-pr2",
      observedRemoteHeadSha: "3333333333333333333333333333333333333333",
      resolvedAt: NOW,
    });

    // PR #5 Run F: genuinely pending approval with full evidence
    seedEvidence(db, workspacesDir, 5, shaPr5, "ws-pr5-valid");
    runsRepo.createIfMissing({
      omegaRunId: "run-pr5-pending",
      prNumber: 5,
      status: "waiting_approval",
      omegaStatus: "waiting",
      currentStage: "push_approval",
      approvalId: "github-push-approval",
      now: NOW,
    });

    const omegaMap = new Map<string, WorkflowRunRecord>([
      ["run-pr1-stale", makeOmegaWaitingRun("run-pr1-stale", 1, "ws-pr1-stale", shaPr1Old, "waiting")],
      ["run-pr1-pushed", makeOmegaWaitingRun("run-pr1-pushed", 1, "ws-pr1-pushed", shaPr1Old, "waiting")],
      ["run-pr2-completed", makeOmegaWaitingRun("run-pr2-completed", 2, "ws-pr2-completed", shaPr2, "succeeded")],
      ["run-pr2-rejected", makeOmegaWaitingRun("run-pr2-rejected", 2, "ws-pr2-rejected", shaPr2, "waiting")],
      ["run-pr2-intent-pushed", makeOmegaWaitingRun("run-pr2-intent-pushed", 2, "ws-pr2-intent", shaPr2, "waiting")],
      ["run-pr5-pending", makeOmegaWaitingRun("run-pr5-pending", 5, "ws-pr5-valid", shaPr5, "waiting")],
    ]);
    const store = {
      get: async (id: string) => omegaMap.get(id),
      list: async () => [...omegaMap.values()],
    };

    const pending = await getPendingApprovalsWithEvidence({ db, store, workspacesDir });
    expect(pending).toHaveLength(1);
    expect(pending[0].omegaRunId).toBe("run-pr5-pending");
    expect(pending[0].prNumber).toBe(5);
    expect(pending[0].canApprove).toBe(true);

    // Historical decisions remain accessible
    const history = getApprovalDecisionHistory(25, db);
    expect(history).toHaveLength(2);
    expect(history.map((h) => h.approval.omegaRunId).sort()).toEqual([
      "run-pr1-pushed",
      "run-pr2-rejected",
    ]);

    // Reconciliation marks stale PR #1 run as stale and pushed run as succeeded without deleting history
    const report = await reconcileOrchestrationRuns({ db, mode: "write", store });
    expect(report.errors).toEqual([]);
    expect(runsRepo.findByOmegaRunId("run-pr1-stale")?.status).toBe("stale");
    expect(runsRepo.findByOmegaRunId("run-pr1-pushed")?.status).toBe("succeeded");
    expect(runsRepo.findByOmegaRunId("run-pr5-pending")?.status).toBe("waiting_approval");
    expect(pushRecords.listApprovalsByOmegaRunId("run-pr1-pushed")).toHaveLength(1);
  });

  it("9-10: technical details start collapsed by default and expand independently per card", () => {
    const initial = createInitialExpandedState();
    expect(isRunExpanded(initial, "run-a")).toBe(false);
    expect(isRunExpanded(initial, "run-b")).toBe(false);

    // Independent toggle: expanding run-a does not expand run-b
    const afterExpandA = toggleRunExpanded(initial, "run-a");
    expect(isRunExpanded(afterExpandA, "run-a")).toBe(true);
    expect(isRunExpanded(afterExpandA, "run-b")).toBe(false);

    const afterCollapseA = toggleRunExpanded(afterExpandA, "run-a");
    expect(isRunExpanded(afterCollapseA, "run-a")).toBe(false);
    expect(isRunExpanded(afterCollapseA, "run-b")).toBe(false);
  });
});
