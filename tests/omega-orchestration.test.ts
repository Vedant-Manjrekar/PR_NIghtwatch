import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase } from "../src/db/client";
import { PullRequestsRepository } from "../src/db/repositories/pull-requests";
import { PushRecordsRepository } from "../src/db/repositories/push-records";
import {
  resumePrNightwatchWorkflow,
  runPrNightwatchWorkflow,
} from "../omega/run";
import { resolveBaseUrl } from "../omega/tools";

describe("Omega Orchestration Workflow", () => {
  let tmpDir: string;
  let runStorePath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-omega-"));
    runStorePath = path.join(tmpDir, "workflow-runs.json");
    process.env.OMEGA_HOME = path.join(tmpDir, ".omega-home");
    delete process.env.PR_NIGHTWATCH_BASE_URL;
  });

  afterEach(() => {
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves PR_NIGHTWATCH_BASE_URL with http://localhost:3000 default", () => {
    expect(resolveBaseUrl()).toBe("http://localhost:3000");
    process.env.PR_NIGHTWATCH_BASE_URL = "http://127.0.0.1:4000/";
    expect(resolveBaseUrl()).toBe("http://127.0.0.1:4000");
    expect(resolveBaseUrl("http://localhost:3001/")).toBe("http://localhost:3001");
  });

  it("orchestrates all 4 agents sequentially, passes workspaceId, and persists durable run", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, body });

      if (url.endsWith("/api/agents/pr-monitor/run")) {
        return new Response(
          JSON.stringify({
            agent: "pr-monitor",
            status: "completed",
            summary: { totalPRs: 1, failing: 1, passing: 0, pending: 0, newPRs: 0, updatedPRs: 0 },
            pullRequests: [
              {
                prNumber: 1,
                number: 1,
                title: "Fix filter",
                overallStatus: "failing",
                headBranch: "fix/filter",
                baseBranch: "main",
                headSha: "sha-1",
                events: ["ci_failure"],
              },
            ],
            timestamp: "2026-12-19T15:00:00Z",
          }),
          { status: 200 }
        );
      }

      if (url.endsWith("/api/agents/failure-investigator/run")) {
        return new Response(
          JSON.stringify({
            agent: "failure-investigator",
            status: "completed",
            prNumber: 1,
            provider: "gemini:gemini-2.5-flash",
            investigation: {
              ciStatus: "failing",
              rootCause: "Incorrect task filter",
              findings: [{ title: "Incorrect task filter", file: "src/services/taskService.js" }],
              suggestedFixSummary: "Return all tasks",
            },
            timestamp: "2026-12-19T15:00:01Z",
          }),
          { status: 200 }
        );
      }

      if (url.endsWith("/api/agents/coding-worker/run")) {
        return new Response(
          JSON.stringify({
            agent: "coding-worker",
            status: "completed",
            prNumber: 1,
            findingIndex: 0,
            workspaceId: "pr-1-f0-ws-123",
            originalHeadSha: "sha-1",
            modifiedFiles: ["src/services/taskService.js"],
            diffSummary: "1 file changed",
            changesReadyForReview: true,
            committed: false,
            pushed: false,
            timestamp: "2026-12-19T15:00:02Z",
          }),
          { status: 200 }
        );
      }

      if (url.endsWith("/api/agents/verification/run")) {
        return new Response(
          JSON.stringify({
            agent: "verification",
            overallStatus: "passed",
            prNumber: 1,
            workspaceId: "pr-1-f0-ws-123",
            originalHeadSha: "sha-1",
            modifiedFiles: ["src/services/taskService.js"],
            timestamp: "2026-12-19T15:00:03Z",
          }),
          { status: 200 }
        );
      }

      if (url.endsWith("/api/agents/quality-gate/run")) {
        return new Response(
          JSON.stringify({
            agent: "sonarqube-gate",
            status: "completed",
            gateStatus: "passed",
            passed: true,
            reason: 'SonarQube check "SonarCloud Code Analysis" completed with conclusion "success" for head SHA sha-1.',
            prNumber: 1,
            headSha: "sha-1",
            checkName: "SonarCloud Code Analysis",
            appName: "SonarQubeCloud",
            appSlug: "sonarqubecloud",
            checkStatus: "completed",
            conclusion: "success",
            detailsUrl: "https://sonarcloud.io/dashboard?id=demo&pullRequest=1",
            timestamp: "2026-12-19T15:00:04Z",
          }),
          { status: 200 }
        );
      }

      if (url.endsWith("/api/agents/github-push/run")) {
        return new Response(
          JSON.stringify({
            agent: "github-push",
            status: "completed",
            prNumber: 1,
            workspaceId: "pr-1-f0-ws-123",
            headBranch: "fix/filter",
            baseBranch: "main",
            originalHeadSha: "sha-1",
            pushedCommitSha: "sha-pushed-1",
            modifiedFiles: ["src/services/taskService.js"],
            autonomous: false,
            omegaRunId: body.omegaRunId ?? null,
            approvalId: body.approvalId ?? null,
            approvedBy: "vedant",
            executionRecordId: 1,
            qualityGateStatus: "passed",
            verificationStatus: "passed",
            timestamp: "2026-12-19T15:00:05Z",
          }),
          { status: 200 }
        );
      }

      return new Response("Not found", { status: 404 });
    });

    const paused = await runPrNightwatchWorkflow({
      prNumber: 1,
      findingIndex: 0,
      baseUrl: "http://localhost:3000",
      fetchImpl: fetchMock,
      runStorePath,
    });

    expect(paused.status).toBe("waiting");
    expect(calls).toEqual([
      { url: "http://localhost:3000/api/agents/pr-monitor/run", body: { prNumber: 1 } },
      { url: "http://localhost:3000/api/agents/failure-investigator/run", body: { prNumber: 1 } },
      { url: "http://localhost:3000/api/agents/coding-worker/run", body: { prNumber: 1, findingIndex: 0 } },
      {
        url: "http://localhost:3000/api/agents/verification/run",
        body: { prNumber: 1, workspaceId: "pr-1-f0-ws-123" },
      },
      {
        url: "http://localhost:3000/api/agents/quality-gate/run",
        body: { prNumber: 1, expectedHeadSha: "sha-1" },
      },
    ]);

    const resumed = await resumePrNightwatchWorkflow({
      runId: paused.runId,
      approved: true,
      approvedBy: "vedant",
      reason: "Verified and safe",
      baseUrl: "http://localhost:3000",
      fetchImpl: fetchMock,
      runStorePath,
    });

    expect(resumed.status).toBe("succeeded");
    expect(calls[calls.length - 1]).toEqual({
      url: "http://localhost:3000/api/agents/github-push/run",
      body: {
        prNumber: 1,
        workspaceId: "pr-1-f0-ws-123",
        omegaRunId: paused.runId,
        approvalId: "github-push-approval",
      },
    });

    const output = resumed.output as Record<string, unknown>;
    expect(output.status).toBe("completed");
    expect(output.prNumber).toBe(1);
    expect((output.coding as Record<string, unknown>).workspaceId).toBe("pr-1-f0-ws-123");
    expect((output.verification as Record<string, unknown>).overallStatus).toBe("passed");
    expect(output.qualityGateResult).toBe("passed");
    expect(output.qualityGateReason).toContain("SonarCloud Code Analysis");
    expect((output.qualityGate as Record<string, unknown>).passed).toBe(true);
    expect((output.push as Record<string, unknown>).pushedCommitSha).toBe("sha-pushed-1");

    // Verify durable run store saved the resumed run
    const store = new FileWorkflowRunStore(runStorePath);
    const saved = await store.get(resumed.runId);
    expect(saved).toBeDefined();
    expect(saved?.status).toBe("succeeded");
  });

  it("populates workspace_id, head_branch, base_branch, and head_sha in push_approvals when resuming with approval", async () => {
    const db = createDatabase(path.join(tmpDir, "omega-approval.db"));
    try {
      const prsRepo = new PullRequestsRepository(db);
      prsRepo.upsert({
        githubPrId: 1001,
        prNumber: 1,
        owner: "Vedant-Manjrekar",
        repo: "Task_Flow_API",
        title: "Fix filter",
        description: null,
        author: "vedant",
        authorAvatarUrl: null,
        headBranch: "bug/incorrect-task-filter",
        baseBranch: "main",
        headSha: "8ceddcf3be30372a724320b30aea9cd085c1d854",
        url: "https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/1",
        state: "open",
        createdAt: "2026-12-19T19:00:00Z",
        updatedAt: "2026-12-19T19:00:00Z",
        syncedAt: "2026-12-19T19:00:00Z",
      });

      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        if (url.pathname === "/api/agents/pr-monitor/run") {
          return new Response(
            JSON.stringify({
              agent: "pr-monitor",
              status: "completed",
              pullRequests: [
                {
                  prNumber: 1,
                  headBranch: "bug/incorrect-task-filter",
                  baseBranch: "main",
                  headSha: "8ceddcf3be30372a724320b30aea9cd085c1d854",
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.pathname === "/api/agents/failure-investigator/run") {
          return new Response(
            JSON.stringify({
              agent: "failure-investigator",
              status: "completed",
              prNumber: 1,
              investigation: {
                ciStatus: "failing",
                rootCause: "Bug",
                findings: [{ title: "Bug", file: "src/index.js" }],
                suggestedFixSummary: "Fix",
              },
            }),
            { status: 200 }
          );
        }
        if (url.pathname === "/api/agents/coding-worker/run") {
          return new Response(
            JSON.stringify({
              agent: "coding-worker",
              status: "completed",
              prNumber: 1,
              workspaceId: "pr-1-f0-2026-12-19T19-24-08-132Z-198ae6c3",
              originalHeadSha: "8ceddcf3be30372a724320b30aea9cd085c1d854",
            }),
            { status: 200 }
          );
        }
        if (url.pathname === "/api/agents/verification/run") {
          return new Response(
            JSON.stringify({
              agent: "verification",
              overallStatus: "passed",
              prNumber: 1,
              workspaceId: "pr-1-f0-2026-12-19T19-24-08-132Z-198ae6c3",
              originalHeadSha: "8ceddcf3be30372a724320b30aea9cd085c1d854",
            }),
            { status: 200 }
          );
        }
        if (url.pathname === "/api/agents/quality-gate/run") {
          return new Response(
            JSON.stringify({
              agent: "sonarqube-gate",
              status: "completed",
              gateStatus: "passed",
              passed: true,
              reason: "Passed",
              prNumber: 1,
              headSha: "8ceddcf3be30372a724320b30aea9cd085c1d854",
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            agent: "github-push",
            status: "completed",
            prNumber: 1,
            workspaceId: "pr-1-f0-2026-12-19T19-24-08-132Z-198ae6c3",
            headBranch: "bug/incorrect-task-filter",
            baseBranch: "main",
            originalHeadSha: "8ceddcf3be30372a724320b30aea9cd085c1d854",
            pushedCommitSha: "pushed-sha-1",
          }),
          { status: 200 }
        );
      });

      const paused = await runPrNightwatchWorkflow({
        prNumber: 1,
        fetchImpl: fetchMock,
        runStorePath,
      });
      expect(paused.status).toBe("waiting");

      const resumed = await resumePrNightwatchWorkflow({
        runId: paused.runId,
        approved: true,
        approvedBy: "vedant",
        reason: "Approved with full binding",
        fetchImpl: fetchMock,
        runStorePath,
        db,
      });
      expect(resumed.status).toBe("succeeded");

      const pushRepo = new PushRecordsRepository(db);
      const approval = pushRepo.findApprovalByRunAndId(
        paused.runId,
        "github-push-approval"
      );
      expect(approval).toBeDefined();
      expect(approval?.prNumber).toBe(1);
      expect(approval?.workspaceId).toBe(
        "pr-1-f0-2026-12-19T19-24-08-132Z-198ae6c3"
      );
      expect(approval?.headBranch).toBe("bug/incorrect-task-filter");
      expect(approval?.baseBranch).toBe("main");
      expect(approval?.headSha).toBe(
        "8ceddcf3be30372a724320b30aea9cd085c1d854"
      );
      expect(approval?.decision).toBe("approved");
    } finally {
      db.close();
    }
  });

  it("refuses to approve resume when workflow outputs are missing binding fields", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/api/agents/pr-monitor/run") {
        return new Response(
          JSON.stringify({
            agent: "pr-monitor",
            status: "completed",
            pullRequests: [{ prNumber: 1, headSha: "sha-1" }],
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/failure-investigator/run") {
        return new Response(
          JSON.stringify({
            agent: "failure-investigator",
            status: "completed",
            prNumber: 1,
            investigation: {
              ciStatus: "failing",
              rootCause: "Bug",
              findings: [{ title: "Bug", file: "src/index.js" }],
              suggestedFixSummary: "Fix",
            },
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/coding-worker/run") {
        return new Response(
          JSON.stringify({
            agent: "coding-worker",
            status: "completed",
            prNumber: 1,
            workspaceId: "pr-1-f0-ws-123",
            originalHeadSha: "sha-1",
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/verification/run") {
        return new Response(
          JSON.stringify({
            agent: "verification",
            overallStatus: "passed",
            prNumber: 1,
            workspaceId: "pr-1-f0-ws-123",
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          agent: "sonarqube-gate",
          status: "completed",
          gateStatus: "passed",
          passed: true,
          reason: "Passed",
          prNumber: 1,
          headSha: "sha-1",
        }),
        { status: 200 }
      );
    });

    const paused = await runPrNightwatchWorkflow({
      prNumber: 1,
      fetchImpl: fetchMock,
      runStorePath,
    });
    expect(paused.status).toBe("waiting");

    await expect(
      resumePrNightwatchWorkflow({
        runId: paused.runId,
        approved: true,
        approvedBy: "vedant",
        fetchImpl: fetchMock,
        runStorePath,
      })
    ).rejects.toThrow(/missing required workflow binding fields.*head_branch.*base_branch/i);
  });

  it("proceeds to Coding Worker and Verification for passing CI with actionable security findings", async () => {
    const calledPaths: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      calledPaths.push(url.pathname);

      if (url.pathname === "/api/agents/pr-monitor/run") {
        return new Response(
          JSON.stringify({
            agent: "pr-monitor",
            status: "completed",
            pullRequests: [{ number: 3, overallStatus: "passing", headSha: "sha-3", events: ["ci_passing"] }],
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/failure-investigator/run") {
        return new Response(
          JSON.stringify({
            agent: "failure-investigator",
            status: "completed",
            prNumber: 3,
            investigation: {
              ciStatus: "passing",
              rootCause: "Mass-assignment vulnerability in task update",
              findings: [{ title: "Mass-assignment", category: "security", severity: "critical" }],
              suggestedFixSummary: "Allowlist fields",
            },
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/coding-worker/run") {
        return new Response(
          JSON.stringify({
            agent: "coding-worker",
            status: "completed",
            prNumber: 3,
            workspaceId: "pr-3-f0-ws-999",
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/verification/run") {
        return new Response(
          JSON.stringify({
            agent: "verification",
            overallStatus: "passed",
            prNumber: 3,
            workspaceId: "pr-3-f0-ws-999",
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          agent: "sonarqube-gate",
          status: "completed",
          gateStatus: "passed",
          passed: true,
          reason: 'SonarQube check "SonarCloud Code Analysis" completed with conclusion "success" for head SHA sha-3.',
          prNumber: 3,
          headSha: "sha-3",
        }),
        { status: 200 }
      );
    });

    const result = await runPrNightwatchWorkflow({
      prNumber: 3,
      fetchImpl: fetchMock,
      runStorePath,
    });

    expect(result.status).toBe("waiting");
    expect(calledPaths).toEqual([
      "/api/agents/pr-monitor/run",
      "/api/agents/failure-investigator/run",
      "/api/agents/coding-worker/run",
      "/api/agents/verification/run",
      "/api/agents/quality-gate/run",
    ]);
  });

  it("stops after Failure Investigator when there are no actionable findings", async () => {
    const calledPaths: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      calledPaths.push(url.pathname);

      if (url.pathname === "/api/agents/pr-monitor/run") {
        return new Response(
          JSON.stringify({ agent: "pr-monitor", status: "completed", pullRequests: [] }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/failure-investigator/run") {
        return new Response(
          JSON.stringify({
            agent: "failure-investigator",
            status: "completed",
            prNumber: 4,
            investigation: {
              ciStatus: "passing",
              rootCause: "No issues found",
              findings: [],
              suggestedFixSummary: "None",
            },
          }),
          { status: 200 }
        );
      }
      return new Response("Should not be called", { status: 500 });
    });

    const result = await runPrNightwatchWorkflow({
      prNumber: 4,
      fetchImpl: fetchMock,
      runStorePath,
    });

    expect(result.status).toBe("succeeded");
    expect(calledPaths).toEqual([
      "/api/agents/pr-monitor/run",
      "/api/agents/failure-investigator/run",
    ]);

    const output = result.output as Record<string, unknown>;
    expect(output.status).toBe("stopped_no_findings");
    expect(output.coding).toBeNull();
    expect(output.verification).toBeNull();
  });

  it("does not run Verification if Coding Worker returns no workspaceId", async () => {
    const calledPaths: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      calledPaths.push(url.pathname);

      if (url.pathname === "/api/agents/pr-monitor/run") {
        return new Response(
          JSON.stringify({ agent: "pr-monitor", status: "completed" }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/failure-investigator/run") {
        return new Response(
          JSON.stringify({
            agent: "failure-investigator",
            status: "completed",
            investigation: { findings: [{ title: "Bug" }] },
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/coding-worker/run") {
        return new Response(
          JSON.stringify({
            agent: "coding-worker",
            status: "completed",
            workspaceId: "",
          }),
          { status: 200 }
        );
      }
      return new Response("Should not be called", { status: 500 });
    });

    const result = await runPrNightwatchWorkflow({
      prNumber: 1,
      fetchImpl: fetchMock,
      runStorePath,
    });

    expect(result.status).toBe("succeeded");
    expect(calledPaths).toEqual([
      "/api/agents/pr-monitor/run",
      "/api/agents/failure-investigator/run",
      "/api/agents/coding-worker/run",
    ]);
    expect((result.output as Record<string, unknown>).status).toBe(
      "stopped_no_workspace"
    );
  });

  it("fails workflow cleanly when an agent HTTP endpoint returns an error", async () => {
    const calledPaths: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      calledPaths.push(url.pathname);

      if (url.pathname === "/api/agents/pr-monitor/run") {
        return new Response(
          JSON.stringify({ agent: "pr-monitor", status: "completed" }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          error: { code: "AI_PROVIDER_NOT_CONFIGURED", message: "Missing key" },
        }),
        { status: 503 }
      );
    });

    const result = await runPrNightwatchWorkflow({
      prNumber: 1,
      fetchImpl: fetchMock,
      runStorePath,
    });

    expect(result.status).toBe("failed");
    expect(calledPaths).toEqual([
      "/api/agents/pr-monitor/run",
      "/api/agents/failure-investigator/run",
    ]);
  });

  it("loads @future-agi/omega-core cleanly under tsx CJS execution (omega:run)", () => {
    const tsxBin = path.resolve(
      process.cwd(),
      process.platform === "win32" ? "node_modules/.bin/tsx.cmd" : "node_modules/.bin/tsx"
    );
    const script = [
      'const { runPrNightwatchWorkflow } = require("./omega/run");',
      `runPrNightwatchWorkflow({ prNumber: 1, baseUrl: "http://127.0.0.1:1", runStorePath: ${JSON.stringify(runStorePath)} })`,
      "  .then((res) => console.log(JSON.stringify(res)))",
      "  .catch((err) => { console.error(err); process.exitCode = 1; });",
    ].join("\n");

    const proc = spawnSync(tsxBin, ["-e", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OMEGA_HOME: path.join(tmpDir, ".omega-home"),
      },
      encoding: "utf8",
    });

    expect(proc.error).toBeUndefined();
    expect(proc.stderr).not.toContain("ERR_PACKAGE_PATH_NOT_EXPORTED");
    if (!proc.stdout.trim()) {
      throw new Error(`Expected JSON stdout from tsx, got stderr: ${proc.stderr}`);
    }
    const parsed = JSON.parse(proc.stdout) as {
      workflowId: string;
      status: string;
      steps: Array<{ nodeId: string; status: string }>;
    };
    expect(parsed.workflowId).toBe("pr-nightwatch-orchestration");
    expect(parsed.status).toBe("failed");
    expect(parsed.steps[0]?.nodeId).toBe("input");
    expect(parsed.steps[0]?.status).toBe("succeeded");
  });

  it.each(["failed", "pending", "missing", "unrecognized", "stale"] as const)(
    "blocks workflow completion when SonarQube Quality Gate status is %s",
    async (gateStatus) => {
      const calledPaths: string[] = [];
      const reason = `Quality gate blocked due to ${gateStatus} check`;
      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        calledPaths.push(url.pathname);

        if (url.pathname === "/api/agents/pr-monitor/run") {
          return new Response(
            JSON.stringify({
              agent: "pr-monitor",
              status: "completed",
              pullRequests: [{ number: 2, headSha: "sha-2", overallStatus: "failing", events: [] }],
            }),
            { status: 200 }
          );
        }
        if (url.pathname === "/api/agents/failure-investigator/run") {
          return new Response(
            JSON.stringify({
              agent: "failure-investigator",
              status: "completed",
              investigation: { findings: [{ title: "Bug" }] },
            }),
            { status: 200 }
          );
        }
        if (url.pathname === "/api/agents/coding-worker/run") {
          return new Response(
            JSON.stringify({
              agent: "coding-worker",
              status: "completed",
              workspaceId: "pr-2-f0-ws-1",
            }),
            { status: 200 }
          );
        }
        if (url.pathname === "/api/agents/verification/run") {
          return new Response(
            JSON.stringify({
              agent: "verification",
              overallStatus: "passed",
              prNumber: 2,
              workspaceId: "pr-2-f0-ws-1",
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            agent: "sonarqube-gate",
            status: "completed",
            gateStatus,
            passed: false,
            reason,
            prNumber: 2,
            headSha: "sha-2",
          }),
          { status: 200 }
        );
      });

      const result = await runPrNightwatchWorkflow({
        prNumber: 2,
        fetchImpl: fetchMock,
        runStorePath,
      });

      expect(result.status).toBe("succeeded");
      expect(calledPaths).toEqual([
        "/api/agents/pr-monitor/run",
        "/api/agents/failure-investigator/run",
        "/api/agents/coding-worker/run",
        "/api/agents/verification/run",
        "/api/agents/quality-gate/run",
      ]);

      const output = result.output as Record<string, unknown>;
      expect(output.status).toBe("blocked_quality_gate");
      expect(output.qualityGateResult).toBe(gateStatus);
      expect(output.qualityGateReason).toBe(reason);
      expect((output.qualityGate as Record<string, unknown>).passed).toBe(false);
    }
  );

  it("stops without pushing when human rejects Omega approval", async () => {
    const calledPaths: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      calledPaths.push(url.pathname);

      if (url.pathname === "/api/agents/pr-monitor/run") {
        return new Response(
          JSON.stringify({
            agent: "pr-monitor",
            status: "completed",
            pullRequests: [{ number: 5, overallStatus: "failing", headSha: "sha-5" }],
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/failure-investigator/run") {
        return new Response(
          JSON.stringify({
            agent: "failure-investigator",
            status: "completed",
            prNumber: 5,
            investigation: { findings: [{ title: "Bug" }] },
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/coding-worker/run") {
        return new Response(
          JSON.stringify({
            agent: "coding-worker",
            status: "completed",
            prNumber: 5,
            workspaceId: "pr-5-f0-ws-5",
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/agents/verification/run") {
        return new Response(
          JSON.stringify({
            agent: "verification",
            overallStatus: "passed",
            prNumber: 5,
            workspaceId: "pr-5-f0-ws-5",
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          agent: "sonarqube-gate",
          status: "completed",
          gateStatus: "passed",
          passed: true,
          reason: "Passed",
          prNumber: 5,
          headSha: "sha-5",
        }),
        { status: 200 }
      );
    });

    const paused = await runPrNightwatchWorkflow({
      prNumber: 5,
      fetchImpl: fetchMock,
      runStorePath,
    });
    expect(paused.status).toBe("waiting");

    const rejected = await resumePrNightwatchWorkflow({
      runId: paused.runId,
      approved: false,
      approvedBy: "vedant",
      reason: "Do not push yet",
      fetchImpl: fetchMock,
      runStorePath,
    });

    expect(rejected.status).toBe("failed");
    expect(calledPaths).not.toContain("/api/agents/github-push/run");
  });
});
