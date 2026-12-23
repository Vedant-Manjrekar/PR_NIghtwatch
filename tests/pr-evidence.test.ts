import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as getPrDetail } from "@/app/api/prs/[prNumber]/route";
import { closeDb, getDb } from "@/db/client";
import { CiChecksRepository } from "@/db/repositories/ci-checks";
import { OrchestrationRunsRepository } from "@/db/repositories/orchestration-runs";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { PushRecordsRepository } from "@/db/repositories/push-records";
import { VerificationsRepository } from "@/db/repositories/verifications";
import type { VerificationReport } from "@/lib/agents/verification/types";
import { buildPrStatusCardViewModel } from "@/lib/dashboard/pr-detail-view";
import { PullRequestService } from "@/services/pr-service";

function makeVerificationReport(params: {
  prNumber: number;
  workspaceId: string;
  originalHeadSha: string;
  overallStatus: "passed" | "failed" | "inconclusive";
  timestamp: string;
}): VerificationReport {
  return {
    agent: "verification",
    overallStatus: params.overallStatus,
    prNumber: params.prNumber,
    workspaceId: params.workspaceId,
    originalHeadSha: params.originalHeadSha,
    modifiedFiles: ["src/tasks.ts"],
    diffSummary: "1 file changed",
    dependencyInstall: {
      status: "passed",
      packageManager: "npm",
      command: "npm ci",
      exitCode: 0,
      durationMs: 100,
      stdout: "",
      stderr: "",
      truncated: false,
      errorMessage: null,
    },
    testResult: {
      status: params.overallStatus === "passed" ? "passed" : "failed",
      command: "npm test",
      exitCode: params.overallStatus === "passed" ? 0 : 1,
      durationMs: 200,
      passedCount: params.overallStatus === "passed" ? 5 : 4,
      failedCount: params.overallStatus === "passed" ? 0 : 1,
      totalCount: 5,
      stdout: "",
      stderr: "",
      truncated: false,
      errorMessage: params.overallStatus === "passed" ? null : "Test failed",
    },
    lintResult: {
      status: "passed",
      command: "npm run lint",
      exitCode: 0,
      durationMs: 50,
      stdout: "",
      stderr: "",
      truncated: false,
      errorMessage: null,
    },
    fixValidation: {
      status: "validated",
      findingIndex: 0,
      findingTitle: "Fix task update",
      targetFile: "src/tasks.ts",
      targetFileModified: true,
      modifiedFiles: ["src/tasks.ts"],
      unrelatedFiles: [],
      evidenceAddressed: true,
      notes: [],
    },
    executionErrors: [],
    securityLimitations: [],
    timestamp: params.timestamp,
  };
}

describe("PR Detail Verification and SonarQube Evidence", () => {
  let tmpDir: string;
  let dbPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-evidence-test-"));
    dbPath = path.join(tmpDir, "test.db");
    process.env.DATABASE_PATH = dbPath;
    process.env.GITHUB_OWNER = "Vedant-Manjrekar";
    process.env.GITHUB_REPO = "Task_Flow_API";
    process.env.GITHUB_TOKEN = "test-token";
  });

  afterEach(() => {
    closeDb();
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedPr(prNumber: number, headSha: string) {
    const db = getDb(dbPath);
    new PullRequestsRepository(db).upsert({
      githubPrId: 1000 + prNumber,
      prNumber,
      owner: "Vedant-Manjrekar",
      repo: "Task_Flow_API",
      title: `PR #${prNumber} fix`,
      description: "Fix bug",
      author: "Vedant-Manjrekar",
      authorAvatarUrl: null,
      headBranch: `fix/pr-${prNumber}`,
      baseBranch: "main",
      headSha,
      url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${prNumber}`,
      state: "open",
      createdAt: "2026-12-22T10:00:00Z",
      updatedAt: "2026-12-22T10:00:00Z",
      syncedAt: "2026-12-22T10:05:00Z",
    });
    return db;
  }

  it("1. shows PASSED for Verification and SonarQube when awaiting approval", async () => {
    const db = seedPr(4, "sha-orig-4");
    new VerificationsRepository(db).saveReport(
      makeVerificationReport({
        prNumber: 4,
        workspaceId: "ws-pr4-1",
        originalHeadSha: "sha-orig-4",
        overallStatus: "passed",
        timestamp: "2026-12-22T10:02:00Z",
      })
    );
    new CiChecksRepository(db).replaceForPrCommit(4, "sha-orig-4", [
      {
        prNumber: 4,
        githubCheckId: 401,
        headSha: "sha-orig-4",
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
        checkKind: "sonarqube",
        status: "completed",
        conclusion: "success",
        normalizedStatus: "passing",
        detailsUrl: "https://sonarcloud.io/project/overview",
        startedAt: "2026-12-22T10:01:00Z",
        completedAt: "2026-12-22T10:02:00Z",
        syncedAt: "2026-12-22T10:03:00Z",
      },
    ]);
    new OrchestrationRunsRepository(db).createIfMissing({
      omegaRunId: "omega-run-4",
      prNumber: 4,
      status: "waiting_approval",
      currentStage: "push_approval",
      approvalId: "approval-4",
      startedAt: "2026-12-22T10:01:00Z",
      now: "2026-12-22T10:03:00Z",
    });

    const res = await getPrDetail(new NextRequest("http://localhost/api/prs/4"), {
      params: { prNumber: "4" },
    });
    expect(res.status).toBe(200);
    const { pullRequest } = await res.json();

    expect(pullRequest.latestVerification.status).toBe("passed");
    expect(pullRequest.latestVerification.omegaRunId).toBe("omega-run-4");
    expect(pullRequest.qualityGate.displayStatus).toBe("passed");

    const card = buildPrStatusCardViewModel({
      currentHeadSha: pullRequest.headSha,
      ciOverallStatus: "SUCCESS",
      ...pullRequest,
    });
    expect(card.verificationLabel).toBe("PASSED");
    expect(card.sonarLabel).toBe("PASSED");
    expect(card.approvalLabel).toBe("WAITING FOR APPROVAL");
  });

  it("2. preserves Verification and SonarQube evidence after approval and push even when headSha advances", () => {
    const db = seedPr(4, "sha-orig-4");
    const checksRepo = new CiChecksRepository(db);
    checksRepo.replaceForPrCommit(4, "sha-orig-4", [
      {
        prNumber: 4,
        githubCheckId: 401,
        headSha: "sha-orig-4",
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
        checkKind: "sonarqube",
        status: "completed",
        conclusion: "success",
        normalizedStatus: "passing",
        detailsUrl: "https://sonarcloud.io/project/overview",
        startedAt: "2026-12-22T10:01:00Z",
        completedAt: "2026-12-22T10:02:00Z",
        syncedAt: "2026-12-22T10:03:00Z",
      },
    ]);
    new VerificationsRepository(db).saveReport(
      makeVerificationReport({
        prNumber: 4,
        workspaceId: "ws-pr4-1",
        originalHeadSha: "sha-orig-4",
        overallStatus: "passed",
        timestamp: "2026-12-22T10:02:00Z",
      })
    );
    const pushRepo = new PushRecordsRepository(db);
    const approval = pushRepo.recordApproval({
      omegaRunId: "omega-run-4",
      approvalId: "approval-4",
      prNumber: 4,
      workspaceId: "ws-pr4-1",
      headSha: "sha-orig-4",
      decision: "approved",
      approvedBy: "dashboard-operator",
      decidedAt: "2026-12-22T10:04:00Z",
    });
    pushRepo.recordExecution({
      prNumber: 4,
      workspaceId: "ws-pr4-1",
      omegaRunId: "omega-run-4",
      approvalRecordId: approval.id,
      headBranch: "fix/pr-4",
      baseBranch: "main",
      originalHeadSha: "sha-orig-4",
      pushedCommitSha: "sha-pushed-4",
      status: "pushed",
      autonomous: false,
      modifiedFiles: ["src/tasks.ts"],
      createdAt: "2026-12-22T10:05:00Z",
    });

    // Simulate PR headSha advancing to pushed commit SHA with no new checks synced yet
    seedPr(4, "sha-pushed-4");
    checksRepo.replaceForPrCommit(4, "sha-pushed-4", []);

    const detail = new PullRequestService(db).getPullRequestDetail(4);
    expect(detail.latestVerification?.status).toBe("passed");
    expect(detail.latestVerification?.headSha).toBe("sha-orig-4");
    expect(detail.latestVerification?.omegaRunId).toBe("omega-run-4");
    expect(detail.qualityGate?.displayStatus).toBe("passed");
    expect(detail.qualityGate?.headSha).toBe("sha-orig-4");
    expect(detail.qualityGate?.isPushedFixEvidence).toBe(true);

    const card = buildPrStatusCardViewModel({
      currentHeadSha: detail.headSha,
      ciOverallStatus: "UNKNOWN",
      ...detail,
    });
    expect(card.pushLabel).toBe("PUSHED");
    expect(card.verificationLabel).toBe("PASSED");
    expect(card.sonarLabel).toBe("PASSED");
  });

  it("3. distinguishes running GitHub checks on pushed commit from authorized Verification and SonarQube gate", () => {
    const db = seedPr(4, "sha-pushed-4");
    const checksRepo = new CiChecksRepository(db);
    checksRepo.replaceForPrCommit(4, "sha-orig-4", [
      {
        prNumber: 4,
        githubCheckId: 401,
        headSha: "sha-orig-4",
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
        checkKind: "sonarqube",
        status: "completed",
        conclusion: "success",
        normalizedStatus: "passing",
        detailsUrl: null,
        startedAt: "2026-12-22T10:01:00Z",
        completedAt: "2026-12-22T10:02:00Z",
        syncedAt: "2026-12-22T10:03:00Z",
      },
    ]);
    checksRepo.replaceForPrCommit(4, "sha-pushed-4", [
      {
        prNumber: 4,
        githubCheckId: 402,
        headSha: "sha-pushed-4",
        name: "test-and-lint",
        appName: "GitHub Actions",
        appSlug: "github-actions",
        checkKind: "ci",
        status: "in_progress",
        conclusion: null,
        normalizedStatus: "pending",
        detailsUrl: null,
        startedAt: "2026-12-22T10:06:00Z",
        completedAt: null,
        syncedAt: "2026-12-22T10:06:30Z",
      },
      {
        prNumber: 4,
        githubCheckId: 403,
        headSha: "sha-pushed-4",
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
        checkKind: "sonarqube",
        status: "in_progress",
        conclusion: null,
        normalizedStatus: "pending",
        detailsUrl: null,
        startedAt: "2026-12-22T10:06:00Z",
        completedAt: null,
        syncedAt: "2026-12-22T10:06:30Z",
      },
    ]);
    new VerificationsRepository(db).saveReport(
      makeVerificationReport({
        prNumber: 4,
        workspaceId: "ws-pr4-1",
        originalHeadSha: "sha-orig-4",
        overallStatus: "passed",
        timestamp: "2026-12-22T10:02:00Z",
      })
    );
    new PushRecordsRepository(db).recordExecution({
      prNumber: 4,
      workspaceId: "ws-pr4-1",
      omegaRunId: "omega-run-4",
      headBranch: "fix/pr-4",
      baseBranch: "main",
      originalHeadSha: "sha-orig-4",
      pushedCommitSha: "sha-pushed-4",
      status: "pushed",
      autonomous: false,
      modifiedFiles: ["src/tasks.ts"],
    });

    const detail = new PullRequestService(db).getPullRequestDetail(4);
    expect(detail.latestVerification?.status).toBe("passed");
    expect(detail.qualityGate?.displayStatus).toBe("passed");
    expect(detail.currentHeadQualityGate?.status).toBe("pending");

    const card = buildPrStatusCardViewModel({
      currentHeadSha: detail.headSha,
      ciOverallStatus: "IN PROGRESS",
      ...detail,
    });
    expect(card.verificationLabel).toBe("PASSED");
    expect(card.sonarLabel).toBe("PASSED");
    expect(card.newCommitChecksRunning).toBe(true);
    expect(card.newCommitHeadSha).toBe("sha-pushed-4");
  });

  it("4. preserves previously recorded PASSED verification when a newer workflow run has no verification result", () => {
    const db = seedPr(5, "sha-5");
    new VerificationsRepository(db).saveReport(
      makeVerificationReport({
        prNumber: 5,
        workspaceId: "ws-pr5-1",
        originalHeadSha: "sha-5",
        overallStatus: "passed",
        timestamp: "2026-12-22T10:02:00Z",
      })
    );
    const runsRepo = new OrchestrationRunsRepository(db);
    runsRepo.createIfMissing({
      omegaRunId: "omega-run-5-old",
      prNumber: 5,
      status: "succeeded",
      currentStage: "push_approval",
      startedAt: "2026-12-22T10:01:00Z",
      now: "2026-12-22T10:03:00Z",
    });
    runsRepo.createIfMissing({
      omegaRunId: "omega-run-5-new",
      prNumber: 5,
      status: "failed",
      currentStage: "pr_monitor",
      startedAt: "2026-12-22T11:00:00Z",
      now: "2026-12-22T11:01:00Z",
    });

    const detail = new PullRequestService(db).getPullRequestDetail(5);
    expect(detail.latestVerification?.status).toBe("passed");

    const card = buildPrStatusCardViewModel({
      currentHeadSha: detail.headSha,
      ciOverallStatus: "UNKNOWN",
      ...detail,
    });
    expect(card.verificationLabel).toBe("PASSED");
  });

  it("5. shows FAILED when a previous successful run is followed by a failed run", () => {
    const db = seedPr(6, "sha-6");
    const verRepo = new VerificationsRepository(db);
    verRepo.saveReport(
      makeVerificationReport({
        prNumber: 6,
        workspaceId: "ws-pr6-1",
        originalHeadSha: "sha-6",
        overallStatus: "passed",
        timestamp: "2026-12-22T10:02:00Z",
      })
    );
    verRepo.saveReport(
      makeVerificationReport({
        prNumber: 6,
        workspaceId: "ws-pr6-2",
        originalHeadSha: "sha-6",
        overallStatus: "failed",
        timestamp: "2026-12-22T11:02:00Z",
      })
    );
    new CiChecksRepository(db).replaceForPrCommit(6, "sha-6", [
      {
        prNumber: 6,
        githubCheckId: 601,
        headSha: "sha-6",
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
        checkKind: "sonarqube",
        status: "completed",
        conclusion: "failure",
        normalizedStatus: "failing",
        detailsUrl: null,
        startedAt: "2026-12-22T11:01:00Z",
        completedAt: "2026-12-22T11:02:00Z",
        syncedAt: "2026-12-22T11:03:00Z",
      },
    ]);

    const detail = new PullRequestService(db).getPullRequestDetail(6);
    const card = buildPrStatusCardViewModel({
      currentHeadSha: detail.headSha,
      ciOverallStatus: "FAILURE",
      ...detail,
    });
    expect(card.verificationLabel).toBe("FAILED");
    expect(card.verificationVariant).toBe("danger");
    expect(card.sonarLabel).toBe("FAILED");
    expect(card.sonarVariant).toBe("danger");
  });

  it("6. shows NOT AVAILABLE when verification and SonarQube records are missing, and isolates other PRs", () => {
    const db = seedPr(7, "sha-7");
    seedPr(8, "sha-8");
    // Seed passing records for PR #8 only
    new VerificationsRepository(db).saveReport(
      makeVerificationReport({
        prNumber: 8,
        workspaceId: "ws-pr8-1",
        originalHeadSha: "sha-8",
        overallStatus: "passed",
        timestamp: "2026-12-22T10:02:00Z",
      })
    );

    const detail7 = new PullRequestService(db).getPullRequestDetail(7);
    const card7 = buildPrStatusCardViewModel({
      currentHeadSha: detail7.headSha,
      ciOverallStatus: "UNKNOWN",
      ...detail7,
    });
    expect(card7.verificationLabel).toBe("NOT AVAILABLE");
    expect(card7.verificationVariant).toBe("neutral");
    expect(card7.sonarLabel).toBe("NOT AVAILABLE");
    expect(card7.sonarVariant).toBe("neutral");
  });
});
