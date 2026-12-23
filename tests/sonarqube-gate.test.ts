import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/config/env";
import { createDatabase } from "@/db/client";
import { CiChecksRepository } from "@/db/repositories/ci-checks";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { classifyCheckKind, isSonarQubeCheck } from "@/lib/ci-status";
import { evaluateSonarQubeQualityGate } from "@/lib/sonarqube-gate";
import type { GitHubClient } from "@/services/github-client";
import { PullRequestService } from "@/services/pr-service";
import { SyncService } from "@/services/sync-service";
import type { GitHubCheckRun, GitHubPullRequest } from "@/types/github";

const TEST_CONFIG = loadConfig({
  GITHUB_TOKEN: "test-token",
  GITHUB_OWNER: "Vedant-Manjrekar",
  GITHUB_REPO: "Task_Flow_API",
  AI_PROVIDER: "gemini",
  DATABASE_PATH: ":memory:",
});

function makePr(prNumber: number, headSha: string): GitHubPullRequest {
  return {
    id: 1000 + prNumber,
    number: prNumber,
    state: "open",
    title: `PR #${prNumber}`,
    body: null,
    html_url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${prNumber}`,
    user: { login: "Vedant-Manjrekar" },
    head: { ref: `feat/pr-${prNumber}`, sha: headSha },
    base: { ref: "main", sha: "base-sha" },
    created_at: "2026-12-19T10:00:00Z",
    updated_at: "2026-12-19T10:05:00Z",
  };
}

describe("SonarQube Quality Gate Detection & Enforcement", () => {
  let db: Database.Database;
  let prsRepo: PullRequestsRepository;
  let checksRepo: CiChecksRepository;
  let prService: PullRequestService;

  beforeEach(() => {
    db = createDatabase(":memory:");
    prsRepo = new PullRequestsRepository(db);
    checksRepo = new CiChecksRepository(db);
    prService = new PullRequestService(db);
  });

  afterEach(() => {
    db.close();
  });

  it("identifies SonarCloud Code Analysis separately from ordinary CI checks and persists appSlug and headSha", async () => {
    const headSha = "c17b0e9286adb6109b9c2089dfcb019030fd8266";
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 155385264772,
        name: "SonarCloud Code Analysis",
        head_sha: headSha,
        status: "completed",
        conclusion: "success",
        details_url: "https://sonarcloud.io/dashboard?id=Vedant-Manjrekar_Task_Flow_API&pullRequest=3",
        started_at: "2026-12-19T10:01:00Z",
        completed_at: "2026-12-19T10:02:00Z",
        app: {
          name: "SonarQubeCloud",
          slug: "sonarqubecloud",
        },
      },
      {
        id: 155385004674,
        name: "test-and-lint",
        head_sha: headSha,
        status: "completed",
        conclusion: "success",
        details_url: "https://github.com/Vedant-Manjrekar/Task_Flow_API/actions/runs/50367389447/job/155385004674",
        started_at: "2026-12-19T10:00:30Z",
        completed_at: "2026-12-19T10:01:30Z",
        app: {
          name: "GitHub Actions",
          slug: "github-actions",
        },
      },
    ];

    const githubClient = {
      fetchOpenPullRequests: vi.fn(),
      fetchPullRequest: vi.fn(async () => makePr(3, headSha)),
      fetchCheckRunsForCommit: vi.fn(async () => checkRuns),
      fetchWorkflowRunsForCommit: vi.fn(async () => []),
    } as unknown as GitHubClient;

    const syncService = new SyncService(db, githubClient, TEST_CONFIG);
    await syncService.syncPullRequests({ prNumber: 3 });

    const persisted = checksRepo.findByPrNumber(3, headSha);
    expect(persisted).toHaveLength(2);

    const sonar = persisted.find((c) => c.name === "SonarCloud Code Analysis");
    const ci = persisted.find((c) => c.name === "test-and-lint");

    expect(sonar?.checkKind).toBe("sonarqube");
    expect(sonar?.appSlug).toBe("sonarqubecloud");
    expect(sonar?.appName).toBe("SonarQubeCloud");
    expect(sonar?.headSha).toBe(headSha);
    expect(sonar?.status).toBe("completed");
    expect(sonar?.conclusion).toBe("success");

    expect(ci?.checkKind).toBe("ci");
    expect(ci?.appSlug).toBe("github-actions");

    const checksResult = prService.getChecksForPullRequest(3);
    expect(checksResult.qualityGate.passed).toBe(true);
    expect(checksResult.qualityGate.status).toBe("passed");
  });

  it("passes only when recognized SonarQube check completed with success on current PR head SHA", () => {
    prsRepo.upsert({
      githubPrId: 101,
      prNumber: 1,
      owner: "Vedant-Manjrekar",
      repo: "Task_Flow_API",
      title: "Fix filter",
      description: null,
      author: "Vedant-Manjrekar",
      authorAvatarUrl: null,
      headBranch: "fix/filter",
      baseBranch: "main",
      headSha: "sha-current",
      url: "https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/1",
      state: "open",
      createdAt: "2026-12-19T10:00:00Z",
      updatedAt: "2026-12-19T10:05:00Z",
      syncedAt: "2026-12-19T10:06:00Z",
    });

    checksRepo.replaceForPrCommit(1, "sha-current", [
      {
        prNumber: 1,
        githubCheckId: 11,
        headSha: "sha-current",
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
        checkKind: "sonarqube",
        status: "completed",
        conclusion: "success",
        normalizedStatus: "passing",
        detailsUrl: "https://sonarcloud.io/dashboard?id=demo&pullRequest=1",
        startedAt: null,
        completedAt: null,
        syncedAt: "2026-12-19T10:06:00Z",
      },
    ]);

    const result = prService.evaluateQualityGate(1, "sha-current");
    expect(result.passed).toBe(true);
    expect(result.status).toBe("passed");
    expect(result.headSha).toBe("sha-current");
    expect(result.checkName).toBe("SonarCloud Code Analysis");
    expect(result.conclusion).toBe("success");
  });

  it("blocks when SonarQube check failed", () => {
    prsRepo.upsert({
      githubPrId: 102,
      prNumber: 2,
      owner: "Vedant-Manjrekar",
      repo: "Task_Flow_API",
      title: "Buggy PR",
      description: null,
      author: "Vedant-Manjrekar",
      authorAvatarUrl: null,
      headBranch: "buggy",
      baseBranch: "main",
      headSha: "sha-2",
      url: "https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/2",
      state: "open",
      createdAt: "2026-12-19T10:00:00Z",
      updatedAt: "2026-12-19T10:05:00Z",
      syncedAt: "2026-12-19T10:06:00Z",
    });

    checksRepo.replaceForPrCommit(2, "sha-2", [
      {
        prNumber: 2,
        githubCheckId: 21,
        headSha: "sha-2",
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
        checkKind: "sonarqube",
        status: "completed",
        conclusion: "failure",
        normalizedStatus: "failing",
        detailsUrl: null,
        startedAt: null,
        completedAt: null,
        syncedAt: "2026-12-19T10:06:00Z",
      },
    ]);

    const result = prService.evaluateQualityGate(2, "sha-2");
    expect(result.passed).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.reason).toContain('conclusion "failure"');
  });

  it("blocks when SonarQube check is pending", () => {
    prsRepo.upsert({
      githubPrId: 103,
      prNumber: 3,
      owner: "Vedant-Manjrekar",
      repo: "Task_Flow_API",
      title: "Pending PR",
      description: null,
      author: "Vedant-Manjrekar",
      authorAvatarUrl: null,
      headBranch: "pending",
      baseBranch: "main",
      headSha: "sha-3",
      url: "https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/3",
      state: "open",
      createdAt: "2026-12-19T10:00:00Z",
      updatedAt: "2026-12-19T10:05:00Z",
      syncedAt: "2026-12-19T10:06:00Z",
    });

    checksRepo.replaceForPrCommit(3, "sha-3", [
      {
        prNumber: 3,
        githubCheckId: 31,
        headSha: "sha-3",
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
        checkKind: "sonarqube",
        status: "in_progress",
        conclusion: null,
        normalizedStatus: "pending",
        detailsUrl: null,
        startedAt: null,
        completedAt: null,
        syncedAt: "2026-12-19T10:06:00Z",
      },
    ]);

    const result = prService.evaluateQualityGate(3, "sha-3");
    expect(result.passed).toBe(false);
    expect(result.status).toBe("pending");
    expect(result.reason).toContain("in_progress");
  });

  it("blocks when SonarQube check is missing even if CI checks pass", () => {
    prsRepo.upsert({
      githubPrId: 104,
      prNumber: 4,
      owner: "Vedant-Manjrekar",
      repo: "Task_Flow_API",
      title: "Missing Sonar PR",
      description: null,
      author: "Vedant-Manjrekar",
      authorAvatarUrl: null,
      headBranch: "missing-sonar",
      baseBranch: "main",
      headSha: "sha-4",
      url: "https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/4",
      state: "open",
      createdAt: "2026-12-19T10:00:00Z",
      updatedAt: "2026-12-19T10:05:00Z",
      syncedAt: "2026-12-19T10:06:00Z",
    });

    checksRepo.replaceForPrCommit(4, "sha-4", [
      {
        prNumber: 4,
        githubCheckId: 41,
        headSha: "sha-4",
        name: "test-and-lint",
        appName: "GitHub Actions",
        appSlug: "github-actions",
        checkKind: "ci",
        status: "completed",
        conclusion: "success",
        normalizedStatus: "passing",
        detailsUrl: null,
        startedAt: null,
        completedAt: null,
        syncedAt: "2026-12-19T10:06:00Z",
      },
    ]);

    const result = prService.evaluateQualityGate(4, "sha-4");
    expect(result.passed).toBe(false);
    expect(result.status).toBe("missing");
  });

  it("blocks when SonarQube check belongs to a stale head SHA or expectedHeadSha mismatches", () => {
    const staleCheckResult = evaluateSonarQubeQualityGate({
      prNumber: 5,
      currentHeadSha: "sha-new",
      checks: [
        {
          id: 1,
          prNumber: 5,
          githubCheckId: 51,
          headSha: "sha-old",
          name: "SonarCloud Code Analysis",
          appName: "SonarQubeCloud",
          appSlug: "sonarqubecloud",
          checkKind: "sonarqube",
          status: "completed",
          conclusion: "success",
          normalizedStatus: "passing",
          detailsUrl: null,
          startedAt: null,
          completedAt: null,
          syncedAt: "2026-12-19T10:06:00Z",
        },
      ],
    });

    expect(staleCheckResult.passed).toBe(false);
    expect(staleCheckResult.status).toBe("stale");
    expect(staleCheckResult.reason).toContain("sha-old");
    expect(staleCheckResult.reason).toContain("sha-new");

    const shaDriftResult = evaluateSonarQubeQualityGate({
      prNumber: 5,
      currentHeadSha: "sha-new",
      expectedHeadSha: "sha-old",
      checks: [],
    });

    expect(shaDriftResult.passed).toBe(false);
    expect(shaDriftResult.status).toBe("stale");
  });

  it("blocks when an unrecognized Sonar check is present", () => {
    expect(
      isSonarQubeCheck({
        name: "Custom Sonar Runner",
        appName: "Custom App",
        appSlug: "custom-app",
      })
    ).toBe(false);
    expect(
      classifyCheckKind({
        name: "SonarCloud Code Analysis",
        appName: "SonarQubeCloud",
        appSlug: "sonarqubecloud",
      })
    ).toBe("sonarqube");

    const unrecognizedResult = evaluateSonarQubeQualityGate({
      prNumber: 6,
      currentHeadSha: "sha-6",
      checks: [
        {
          id: 2,
          prNumber: 6,
          githubCheckId: 61,
          headSha: "sha-6",
          name: "Custom Sonar Runner",
          appName: "Custom App",
          appSlug: "custom-app",
          checkKind: "ci",
          status: "completed",
          conclusion: "success",
          normalizedStatus: "passing",
          detailsUrl: null,
          startedAt: null,
          completedAt: null,
          syncedAt: "2026-12-19T10:06:00Z",
        },
      ],
    });

    expect(unrecognizedResult.passed).toBe(false);
    expect(unrecognizedResult.status).toBe("unrecognized");
  });
});
