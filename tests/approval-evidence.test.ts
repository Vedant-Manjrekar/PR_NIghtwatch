import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowRunRecord } from "@future-agi/omega-core";
import { SCHEMA_SQL } from "@/db/schema";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { OrchestrationRunsRepository } from "@/db/repositories/orchestration-runs";
import { InvestigationsRepository } from "@/db/repositories/investigations";
import { VerificationsRepository } from "@/db/repositories/verifications";
import { CiChecksRepository } from "@/db/repositories/ci-checks";
import { deriveCanonicalRunState } from "@/lib/dashboard/lifecycle";
import { resolvePendingApprovalEvidence } from "@/lib/dashboard/approval-evidence";
import { reconcileOrchestrationRuns } from "@/lib/recovery/reconciliation";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-approval-ev-"));
  tempDirs.push(dir);
  return dir;
}

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  return db;
}

function seedPr(
  db: Database.Database,
  overrides: Partial<{
    prNumber: number;
    owner: string;
    repo: string;
    title: string;
    headBranch: string;
    baseBranch: string;
    headSha: string;
    state: "open" | "closed";
  }> = {}
) {
  const prNumber = overrides.prNumber ?? 1;
  const prs = new PullRequestsRepository(db);
  prs.upsert({
    githubPrId: 1000 + prNumber,
    prNumber,
    owner: overrides.owner ?? "Vedant-Manjrekar",
    repo: overrides.repo ?? "Task_Flow_API",
    title: overrides.title ?? `PR #${prNumber} fix`,
    description: "Test PR",
    author: "vedant",
    authorAvatarUrl: null,
    headBranch: overrides.headBranch ?? `fix/pr-${prNumber}`,
    baseBranch: overrides.baseBranch ?? "main",
    headSha: overrides.headSha ?? "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${prNumber}`,
    state: overrides.state ?? "open",
    createdAt: "2026-12-19T10:00:00.000Z",
    updatedAt: "2026-12-19T10:00:00.000Z",
    syncedAt: "2026-12-19T10:00:00.000Z",
  });
}

function makeOmegaRecord(params: {
  runId: string;
  prNumber: number | null;
  findingIndex?: number;
  workspaceId?: string;
  headSha?: string;
  rootCause?: string;
  findingTitle?: string;
  includeInvestigation?: boolean;
  includeVerification?: boolean;
  verificationStatus?: "passed" | "failed";
  modifiedFiles?: string[];
  includeSonarQube?: boolean;
  sonarPassed?: boolean;
  sonarHeadSha?: string;
  stepPrNumberOverride?: number;
}): WorkflowRunRecord {
  const headSha = params.headSha ?? "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
  const workspaceId = params.workspaceId ?? "ws-run-1";
  const stepPr = params.stepPrNumberOverride ?? params.prNumber ?? 1;
  const steps: Array<Record<string, unknown>> = [];

  if (params.includeInvestigation !== false) {
    steps.push({
      nodeId: "failure_investigator",
      status: "succeeded",
      output: {
        content: {
          agent: "failure-investigator",
          prNumber: stepPr,
          provider: "gemini:gemini-2.5-flash",
          timestamp: "2026-12-19T19:24:07.531Z",
          investigation: {
            ciStatus: "failing",
            rootCause: params.rootCause ?? "Incorrect filter in getAllTasks()",
            suggestedFixSummary: "Remove completed-only filter",
            findings: [
              {
                title: params.findingTitle ?? "Incorrect task filter",
                summary: "Filters out incomplete tasks",
                file: "src/services/taskService.js",
                line: 45,
                confidence: "high",
                suggestedFix: "Return all tasks",
              },
            ],
          },
        },
      },
    });
  }

  steps.push({
    nodeId: "coding_worker",
    status: "succeeded",
    output: {
      content: {
        agent: "coding-worker",
        prNumber: stepPr,
        originalHeadSha: headSha,
        workspaceId,
        modifiedFiles: params.modifiedFiles ?? ["src/services/taskService.js"],
      },
    },
  });

  if (params.includeVerification !== false) {
    const vStatus = params.verificationStatus ?? "passed";
    steps.push({
      nodeId: "verification",
      status: "succeeded",
      output: {
        content: {
          agent: "verification",
          overallStatus: vStatus,
          prNumber: stepPr,
          workspaceId,
          originalHeadSha: headSha,
          modifiedFiles: params.modifiedFiles ?? ["src/services/taskService.js"],
          diffSummary: "1 file changed",
          testResult: {
            status: vStatus,
            passedCount: vStatus === "passed" ? 21 : 19,
            failedCount: vStatus === "passed" ? 0 : 2,
            totalCount: 21,
            durationMs: 1200,
          },
          lintResult: { status: "passed" },
          timestamp: "2026-12-19T19:24:33.953Z",
        },
      },
    });
  }

  if (params.includeSonarQube !== false) {
    const passed = params.sonarPassed ?? true;
    steps.push({
      nodeId: "sonarqube_gate",
      status: "succeeded",
      output: {
        content: {
          agent: "sonarqube-gate",
          gateStatus: passed ? "passed" : "failed",
          passed,
          reason: passed ? "Quality gate passed" : "Quality gate failed",
          prNumber: stepPr,
          headSha: params.sonarHeadSha ?? headSha,
          checkName: "SonarCloud Code Analysis",
          conclusion: passed ? "success" : "failure",
          detailsUrl: "https://sonarcloud.io/dashboard?id=test&pullRequest=1",
          timestamp: "2026-12-19T19:24:34.030Z",
        },
      },
    });
  }

  steps.push({
    nodeId: "push_approval",
    status: "waiting",
    output: {
      waiting: {
        kind: "approval",
        nodeId: "push_approval",
        approvalId: "github-push-approval",
      },
    },
  });

  return {
    id: params.runId,
    workflowId: "pr-nightwatch-orchestration",
    status: "waiting",
    startedAt: "2026-12-19T19:24:01.878Z",
    updatedAt: "2026-12-19T19:24:34.044Z",
    input:
      params.prNumber !== null
        ? { input: { prNumber: params.prNumber, findingIndex: params.findingIndex ?? 0 } }
        : {},
    run: { steps },
  } as unknown as WorkflowRunRecord;
}

function buildPendingInput(db: Database.Database, runId: string, prNumber: number | null) {
  const runsRepo = new OrchestrationRunsRepository(db);
  const run = runsRepo.createIfMissing({
    omegaRunId: runId,
    workflowId: "pr-nightwatch-orchestration",
    prNumber,
    findingIndex: 0,
    status: "waiting_approval",
    omegaStatus: "waiting",
    currentStage: "push_approval",
    approvalId: "github-push-approval",
    startedAt: "2026-12-19T19:24:01.878Z",
  });
  const canonical = deriveCanonicalRunState({ run });
  return {
    run,
    canonical,
    prNumber: run.prNumber,
    prTitle: null,
    prUrl: null,
    headBranch: null,
    baseBranch: null,
    headSha: null,
    repository: null,
    latestVerification: null,
    qualityGate: null,
    approvalId: run.approvalId,
    waitingSince: run.lastTransitionAt,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("approval evidence resolution & safety", () => {
  it("1. Approval card correctly resolves its PR", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    fs.mkdirSync(path.join(wsDir, "ws-pr-1"), { recursive: true });
    seedPr(db, { prNumber: 1, title: "Fix task filter" });

    const runId = "workflow_run_pr1";
    const record = makeOmegaRecord({ runId, prNumber: 1, workspaceId: "ws-pr-1" });
    const pending = buildPendingInput(db, runId, 1);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.prAssociationMissing).toBe(false);
    expect(enriched.prNumber).toBe(1);
    expect(enriched.prTitle).toBe("Fix task filter");
    expect(enriched.repository).toBe("Vedant-Manjrekar/Task_Flow_API");
    expect(enriched.headBranch).toBe("fix/pr-1");
    expect(enriched.baseBranch).toBe("main");
    expect(enriched.prState).toBe("open");
    expect(enriched.prUrl).toBe("https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/1");
  });

  it("2. Investigation evidence is retrieved for the correct run", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    fs.mkdirSync(path.join(wsDir, "ws-run-a"), { recursive: true });
    seedPr(db, { prNumber: 1 });

    // Seed a different investigation in SQLite to ensure run-scoped Omega step wins
    new InvestigationsRepository(db).saveReport(
      {
        agent: "failure-investigator",
        status: "completed",
        prNumber: 1,
        provider: "gemini:test",
        timestamp: "2026-12-20T00:00:00.000Z",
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
          rootCause: "WRONG OTHER RUN ROOT CAUSE",
          suggestedFixSummary: "Wrong summary",
          findings: [],
        },
      },
      "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111"
    );

    const runId = "workflow_run_a";
    const record = makeOmegaRecord({
      runId,
      prNumber: 1,
      workspaceId: "ws-run-a",
      rootCause: "Exact run A root cause",
      findingTitle: "Exact run A failure",
    });
    const pending = buildPendingInput(db, runId, 1);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.investigation?.rootCause).toBe("Exact run A root cause");
    expect(enriched.investigation?.identifiedFailure).toBe("Exact run A failure");
    expect(enriched.investigation?.fileLocation).toBe("src/services/taskService.js:45");
  });

  it("3. Verification evidence is retrieved for the correct workspace", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    fs.mkdirSync(path.join(wsDir, "ws-exact"), { recursive: true });
    seedPr(db, { prNumber: 1 });

    // Seed a failing verification on a DIFFERENT workspace for the same PR
    new VerificationsRepository(db).saveReport({
      agent: "verification",
      overallStatus: "failed",
      prNumber: 1,
      workspaceId: "ws-other",
      originalHeadSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      modifiedFiles: ["other.js"],
      diffSummary: "other",
      dependencyInstall: { status: "passed", packageManager: "npm", command: "npm ci", exitCode: 0, durationMs: 100, stdout: "", stderr: "", truncated: false, errorMessage: null },
      testResult: { status: "failed", command: "npm test", exitCode: 1, durationMs: 100, passedCount: 0, failedCount: 5, totalCount: 5, stdout: "", stderr: "", truncated: false, errorMessage: "failed" },
      lintResult: { status: "passed", command: "npm run lint", exitCode: 0, durationMs: 50, stdout: "", stderr: "", truncated: false, errorMessage: null },
      fixValidation: { status: "validated", findingIndex: 0, findingTitle: "f", targetFile: "other.js", targetFileModified: true, modifiedFiles: ["other.js"], unrelatedFiles: [], evidenceAddressed: true, notes: [] },
      executionErrors: [],
      securityLimitations: [],
      timestamp: "2026-12-20T00:00:00.000Z",
    });

    const runId = "workflow_run_ws";
    const record = makeOmegaRecord({
      runId,
      prNumber: 1,
      workspaceId: "ws-exact",
      verificationStatus: "passed",
    });
    const pending = buildPendingInput(db, runId, 1);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.verification?.workspaceId).toBe("ws-exact");
    expect(enriched.verification?.status).toBe("passed");
    expect(enriched.verification?.testResults?.passed).toBe(21);
  });

  it("4. SonarQube result is associated with the correct commit", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    fs.mkdirSync(path.join(wsDir, "ws-sq"), { recursive: true });
    const sha = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
    seedPr(db, { prNumber: 1, headSha: sha });

    const runId = "workflow_run_sq";
    const record = makeOmegaRecord({
      runId,
      prNumber: 1,
      workspaceId: "ws-sq",
      headSha: sha,
      sonarPassed: true,
      sonarHeadSha: sha,
    });
    const pending = buildPendingInput(db, runId, 1);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.qualityGate?.status).toBe("passed");
    expect(enriched.qualityGate?.passed).toBe(true);
    expect(enriched.qualityGate?.evaluatedHeadSha).toBe(sha);
  });

  it("5. Missing PR association is handled safely", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    seedPr(db, { prNumber: 1 });

    const runId = "workflow_run_no_pr";
    const record = makeOmegaRecord({ runId, prNumber: null });
    const pending = buildPendingInput(db, runId, null);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.prAssociationMissing).toBe(true);
    expect(enriched.prAssociationWarning).toContain("no linked PR");
    expect(enriched.investigation).toBeNull();
    expect(enriched.verification).toBeNull();
    expect(enriched.qualityGate).toBeNull();
    expect(enriched.canApprove).toBe(false);
  });

  it("6. Evidence from another workflow/PR cannot leak into the card", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    fs.mkdirSync(path.join(wsDir, "ws-leak"), { recursive: true });
    seedPr(db, { prNumber: 1 });
    seedPr(db, { prNumber: 2 });

    const runId = "workflow_run_leak";
    // Steps claim PR #2 even though run input is PR #1
    const record = makeOmegaRecord({
      runId,
      prNumber: 1,
      stepPrNumberOverride: 2,
      workspaceId: "ws-leak",
    });
    const pending = buildPendingInput(db, runId, 1);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.investigation).toBeNull();
    expect(enriched.verification).toBeNull();
    expect(enriched.qualityGate).toBeNull();
    expect(enriched.canApprove).toBe(false);
  });

  it("7. Missing verification blocks approval", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    fs.mkdirSync(path.join(wsDir, "ws-no-ver"), { recursive: true });
    seedPr(db, { prNumber: 1 });

    const runId = "workflow_run_no_ver";
    const record = makeOmegaRecord({
      runId,
      prNumber: 1,
      workspaceId: "ws-no-ver",
      includeVerification: false,
    });
    const pending = buildPendingInput(db, runId, 1);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.verification).toBeNull();
    expect(enriched.canApprove).toBe(false);
    expect(enriched.approvalBlockedReasons.some((r) => r.includes("verification"))).toBe(true);
  });

  it("8. Missing SonarQube evidence blocks approval", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    fs.mkdirSync(path.join(wsDir, "ws-no-sq"), { recursive: true });
    seedPr(db, { prNumber: 1 });

    const runId = "workflow_run_no_sq";
    const record = makeOmegaRecord({
      runId,
      prNumber: 1,
      workspaceId: "ws-no-sq",
      includeSonarQube: false,
    });
    const pending = buildPendingInput(db, runId, 1);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.qualityGate).toBeNull();
    expect(enriched.canApprove).toBe(false);
    expect(enriched.approvalBlockedReasons.some((r) => r.includes("SonarQube"))).toBe(true);
  });

  it("9. Stale head SHA blocks approval", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    fs.mkdirSync(path.join(wsDir, "ws-stale"), { recursive: true });
    seedPr(db, {
      prNumber: 1,
      headSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    });

    const runId = "workflow_run_stale";
    const record = makeOmegaRecord({
      runId,
      prNumber: 1,
      workspaceId: "ws-stale",
      headSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    });
    const pending = buildPendingInput(db, runId, 1);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.canApprove).toBe(false);
    expect(enriched.approvalBlockedReasons.some((r) => r.includes("Stale head SHA"))).toBe(true);
  });

  it("10. Valid evidence allows the approval action to proceed", async () => {
    const db = createTestDb();
    const wsDir = makeTempDir();
    fs.mkdirSync(path.join(wsDir, "ws-valid"), { recursive: true });
    const sha = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
    seedPr(db, { prNumber: 1, headSha: sha, state: "open" });

    new CiChecksRepository(db).replaceForPrCommit(1, sha, [
      {
        prNumber: 1,
        githubCheckId: 901,
        headSha: sha,
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
        checkKind: "sonarqube",
        status: "completed",
        conclusion: "success",
        normalizedStatus: "passing",
        detailsUrl: "https://sonarcloud.io/dashboard?id=test&pullRequest=1",
        startedAt: "2026-12-19T19:24:30.000Z",
        completedAt: "2026-12-19T19:24:34.000Z",
        syncedAt: "2026-12-19T19:24:34.000Z",
      },
    ]);

    const runId = "workflow_run_valid";
    const record = makeOmegaRecord({
      runId,
      prNumber: 1,
      workspaceId: "ws-valid",
      headSha: sha,
    });
    const pending = buildPendingInput(db, runId, 1);

    const enriched = await resolvePendingApprovalEvidence(pending, {
      db,
      store: { get: async () => record },
      workspacesDir: wsDir,
    });

    expect(enriched.approvalBlockedReasons).toEqual([]);
    expect(enriched.canApprove).toBe(true);
    expect(enriched.canReject).toBe(true);
    expect(enriched.verification?.status).toBe("passed");
    expect(enriched.qualityGate?.status).toBe("passed");
  });

  it("reconcileOrchestrationRuns backfills missing prNumber, stage, and approvalId", async () => {
    const db = createTestDb();
    const runId = "workflow_run_backfill_meta";
    const runsRepo = new OrchestrationRunsRepository(db);
    runsRepo.createIfMissing({
      omegaRunId: runId,
      workflowId: "pr-nightwatch-orchestration",
      prNumber: null,
      findingIndex: null,
      currentStage: null,
      approvalId: null,
      status: "waiting_approval",
      omegaStatus: "waiting",
    });

    const record = makeOmegaRecord({ runId, prNumber: 1, findingIndex: 0 });
    await reconcileOrchestrationRuns({
      db,
      mode: "write",
      store: {
        list: async () => [record],
        get: async (id) => (id === runId ? record : undefined),
      },
    });

    const updated = runsRepo.findByOmegaRunId(runId);
    expect(updated?.prNumber).toBe(1);
    expect(updated?.findingIndex).toBe(0);
    expect(updated?.currentStage).toBe("push_approval");
    expect(updated?.approvalId).toBe("github-push-approval");
  });
});
