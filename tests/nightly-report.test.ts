import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, createDatabase } from "@/db/client";
import { NightlyReportsRepository } from "@/db/repositories/nightly-reports";
import {
  buildNightlySummary,
  ensureRecentReports,
  generateNightlyReport,
} from "@/lib/reports/nightly-report";
import {
  addCalendarDays,
  dayBoundsInTimezone,
  dateInTimezone,
  isReportDate,
  mostRecentCompletedReportDate,
} from "@/lib/reports/time";
import { FakeClock } from "@/lib/recovery/clock";
import { RunnerLogger } from "@/lib/runner/structured-logger";
import { SupervisedRunner } from "@/lib/runner/runner";
import { makeConfig } from "./runner-test-utils";

const PERIOD_START = "2026-12-20T00:00:00.000Z";
const PERIOD_END = "2026-12-21T00:00:00.000Z";
const IN_PERIOD = "2026-12-20T12:00:00.000Z";
const OUT_OF_PERIOD = "2026-12-19T12:00:00.000Z";

function seedPr(
  db: Database.Database,
  prNumber: number,
  options: { title?: string; headSha?: string; createdAt?: string } = {}
): void {
  db.prepare(
    `INSERT INTO pull_requests (
       github_pr_id, pr_number, owner, repo, title, author,
       head_branch, base_branch, head_sha, url, state,
       created_at, updated_at, synced_at
     ) VALUES (?, ?, 'owner', 'repo', ?, 'author',
               'feat/x', 'main', ?, ?, 'open',
               ?, ?, ?)`
  ).run(
    1000 + prNumber,
    prNumber,
    options.title ?? `PR ${prNumber}`,
    options.headSha ?? `sha-${prNumber}`,
    `https://github.com/owner/repo/pull/${prNumber}`,
    options.createdAt ?? "2026-12-01T00:00:00.000Z",
    options.createdAt ?? "2026-12-01T00:00:00.000Z",
    options.createdAt ?? "2026-12-01T00:00:00.000Z"
  );
}

function seedVerification(
  db: Database.Database,
  input: {
    prNumber: number;
    workspaceId: string;
    overallStatus: "passed" | "failed" | "inconclusive";
    createdAt: string;
  }
): void {
  db.prepare(
    `INSERT INTO verification_reports (
       pr_number, workspace_id, head_sha, overall_status,
       dependency_status, test_status, lint_status, fix_validation_status,
       report_json, created_at
     ) VALUES (?, ?, ?, ?, 'passed', ?, 'passed', 'passed', '{}', ?)`
  ).run(
    input.prNumber,
    input.workspaceId,
    `sha-${input.prNumber}`,
    input.overallStatus,
    input.overallStatus === "passed" ? "passed" : "failed",
    input.createdAt
  );
}

function seedRun(
  db: Database.Database,
  input: {
    omegaRunId: string;
    prNumber?: number | null;
    status: string;
    completedAt?: string | null;
    lastTransitionAt?: string;
    lastErrorMessage?: string | null;
  }
): void {
  const lastTransitionAt = input.lastTransitionAt ?? IN_PERIOD;
  db.prepare(
    `INSERT INTO orchestration_runs (
       omega_run_id, pr_number, status, completed_at,
       last_transition_at, created_at, updated_at, last_error_message
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.omegaRunId,
    input.prNumber ?? null,
    input.status,
    input.completedAt ?? null,
    lastTransitionAt,
    lastTransitionAt,
    lastTransitionAt,
    input.lastErrorMessage ?? null
  );
}

function seedRunEvent(
  db: Database.Database,
  input: { omegaRunId: string; eventType: string; createdAt: string }
): void {
  db.prepare(
    `INSERT INTO orchestration_run_events (omega_run_id, event_type, created_at)
     VALUES (?, ?, ?)`
  ).run(input.omegaRunId, input.eventType, input.createdAt);
}

function seedApproval(
  db: Database.Database,
  input: {
    omegaRunId: string;
    approvalId: string;
    prNumber: number;
    decision: "approved" | "rejected";
    decidedAt: string;
    approvedBy?: string | null;
    reason?: string | null;
    headSha?: string | null;
  }
): number {
  const result = db
    .prepare(
      `INSERT INTO push_approvals (
         omega_run_id, approval_id, pr_number, decision,
         approved_by, reason, decided_at, head_sha
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.omegaRunId,
      input.approvalId,
      input.prNumber,
      input.decision,
      input.approvedBy ?? "reviewer",
      input.reason ?? null,
      input.decidedAt,
      input.headSha ?? `sha-${input.prNumber}`
    );
  return Number(result.lastInsertRowid);
}

function seedPushExecution(
  db: Database.Database,
  input: {
    prNumber: number;
    workspaceId: string;
    status: "pushed" | "rejected" | "failed";
    createdAt: string;
    approvalRecordId?: number | null;
    pushedCommitSha?: string | null;
    originalHeadSha?: string;
    autonomous?: boolean;
    errorMessage?: string | null;
  }
): void {
  db.prepare(
    `INSERT INTO push_executions (
       pr_number, workspace_id, approval_record_id,
       head_branch, base_branch, original_head_sha, pushed_commit_sha,
       status, autonomous, modified_files_json, error_message, created_at
     ) VALUES (?, ?, ?, 'feat/x', 'main', ?, ?, ?, ?, '[]', ?, ?)`
  ).run(
    input.prNumber,
    input.workspaceId,
    input.approvalRecordId ?? null,
    input.originalHeadSha ?? `sha-${input.prNumber}`,
    input.pushedCommitSha ?? null,
    input.status,
    input.autonomous ? 1 : 0,
    input.errorMessage ?? null,
    input.createdAt
  );
}

function seedMonitoringEvent(
  db: Database.Database,
  input: { prNumber: number; eventType: string; createdAt: string }
): void {
  db.prepare(
    `INSERT INTO monitoring_events (
       pr_number, head_sha, event_type, overall_status, created_at, updated_at
     ) VALUES (?, ?, ?, 'failing', ?, ?)`
  ).run(
    input.prNumber,
    `sha-${input.prNumber}`,
    input.eventType,
    input.createdAt,
    input.createdAt
  );
}

function buildSummary(db: Database.Database) {
  return buildNightlySummary(db, {
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    config: { githubOwner: "owner", githubRepo: "repo" },
  });
}

describe("nightly report time helpers", () => {
  it("validates report dates", () => {
    expect(isReportDate("2026-12-20")).toBe(true);
    expect(isReportDate("2026-02-30")).toBe(false);
    expect(isReportDate("2026-13-01")).toBe(false);
    expect(isReportDate("2026-12-20 ")).toBe(false);
    expect(isReportDate("not-a-date")).toBe(false);
  });

  it("does calendar arithmetic across year boundaries", () => {
    expect(addCalendarDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addCalendarDays("2027-01-01", -1)).toBe("2026-12-31");
    expect(addCalendarDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("resolves the local date per timezone (year boundary)", () => {
    const instant = Date.parse("2026-12-31T23:30:00-05:00");
    expect(dateInTimezone(instant, "America/New_York")).toBe("2026-12-31");
    expect(dateInTimezone(instant, "UTC")).toBe("2027-01-01");
    expect(dateInTimezone(instant, "Asia/Kolkata")).toBe("2027-01-01");
  });

  it("computes UTC period bounds for fixed-offset and DST timezones", () => {
    expect(dayBoundsInTimezone("2026-12-20", "UTC")).toEqual({
      periodStart: "2026-12-20T00:00:00.000Z",
      periodEnd: "2026-12-21T00:00:00.000Z",
    });
    // Kolkata is UTC+5 year-round.
    expect(dayBoundsInTimezone("2026-12-20", "Asia/Kolkata")).toEqual({
      periodStart: "2026-12-19T18:30:00.000Z",
      periodEnd: "2026-12-20T18:30:00.000Z",
    });
    // New York in December is UTC-5.
    expect(dayBoundsInTimezone("2026-12-30", "America/New_York")).toEqual({
      periodStart: "2026-12-30T05:00:00.000Z",
      periodEnd: "2026-12-31T05:00:00.000Z",
    });
    // DST spring-forward day in New York (2026-03-08) is 23 hours long.
    expect(dayBoundsInTimezone("2026-03-08", "America/New_York")).toEqual({
      periodStart: "2026-03-08T05:00:00.000Z",
      periodEnd: "2026-03-09T04:00:00.000Z",
    });
  });

  it("reports only completed days as most recent", () => {
    expect(
      mostRecentCompletedReportDate(Date.parse("2027-01-01T00:30:00.000Z"), "UTC")
    ).toBe("2026-12-31");
    // 2027-01-01T04:00Z is still 2026-12-31 23:00 in New York.
    expect(
      mostRecentCompletedReportDate(Date.parse("2027-01-01T04:00:00.000Z"), "America/New_York")
    ).toBe("2026-12-30");
  });
});

describe("buildNightlySummary — empty reporting period", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createDatabase(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  it("reports zeros without fabricating outcomes", () => {
    const summary = buildSummary(db);
    expect(summary.activity).toEqual({
      prsTracked: 0,
      prsWithMonitoringActivity: 0,
      newPrsDetected: 0,
      newFailuresDetected: 0,
      prsInvestigated: 0,
      fixesProposed: 0,
    });
    expect(summary.repairOutcomes.fixesPushed).toBe(0);
    expect(summary.repairOutcomes.fixesVerified).toBe(0);
    expect(summary.repairOutcomes.fixesAwaitingApproval).toBe(0);
    expect(summary.humanIntervention.approvalsGranted).toBe(0);
    expect(summary.humanIntervention.approvalsRejected).toBe(0);
    expect(summary.humanIntervention.decisions).toEqual([]);
    expect(summary.humanIntervention.pendingNow).toEqual([]);
    expect(summary.highlights.pushedFixes).toEqual([]);
    expect(summary.highlights.failedVerifications).toEqual([]);
    expect(summary.reliability.runnerAvailability).toBeNull();
    expect(summary.reliability.lastSystemError).toBeNull();
  });

  it("never counts records outside the period", () => {
    seedPr(db, 7);
    seedVerification(db, {
      prNumber: 7,
      workspaceId: "ws-old",
      overallStatus: "passed",
      createdAt: OUT_OF_PERIOD,
    });
    seedApproval(db, {
      omegaRunId: "run-old",
      approvalId: "ap-old",
      prNumber: 7,
      decision: "approved",
      decidedAt: OUT_OF_PERIOD,
    });
    seedPushExecution(db, {
      prNumber: 7,
      workspaceId: "ws-old",
      status: "pushed",
      createdAt: OUT_OF_PERIOD,
      pushedCommitSha: "old-sha",
    });
    const summary = buildSummary(db);
    expect(summary.repairOutcomes.fixesVerified).toBe(0);
    expect(summary.repairOutcomes.fixesPushed).toBe(0);
    expect(summary.humanIntervention.approvalsGranted).toBe(0);
  });
});

describe("buildNightlySummary — repair outcomes", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createDatabase(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  it("reports a fully successful fix with real SHAs and approval linkage", () => {
    seedPr(db, 42, { title: "Fix login" });
    seedVerification(db, {
      prNumber: 42,
      workspaceId: "ws-42",
      overallStatus: "passed",
      createdAt: IN_PERIOD,
    });
    seedRun(db, {
      omegaRunId: "run-42",
      prNumber: 42,
      status: "succeeded",
      completedAt: IN_PERIOD,
    });
    seedRunEvent(db, {
      omegaRunId: "run-42",
      eventType: "approval_requested",
      createdAt: IN_PERIOD,
    });
    const approvalId = seedApproval(db, {
      omegaRunId: "run-42",
      approvalId: "ap-42",
      prNumber: 42,
      decision: "approved",
      decidedAt: IN_PERIOD,
      approvedBy: "alice",
    });
    seedPushExecution(db, {
      prNumber: 42,
      workspaceId: "ws-42",
      status: "pushed",
      createdAt: IN_PERIOD,
      approvalRecordId: approvalId,
      pushedCommitSha: "new-head-sha-42",
      originalHeadSha: "old-head-sha-42",
    });

    const summary = buildSummary(db);
    expect(summary.repairOutcomes.fixesVerified).toBe(1);
    expect(summary.repairOutcomes.approvalsRequested).toBe(1);
    expect(summary.humanIntervention.approvalsGranted).toBe(1);
    expect(summary.repairOutcomes.fixesPushed).toBe(1);
    expect(summary.repairOutcomes.fixesAwaitingApproval).toBe(0);
    expect(summary.highlights.pushedFixes).toHaveLength(1);
    expect(summary.highlights.pushedFixes[0]).toMatchObject({
      prNumber: 42,
      prTitle: "Fix login",
      originalHeadSha: "old-head-sha-42",
      pushedCommitSha: "new-head-sha-42",
      approval: { decision: "approved", approvedBy: "alice" },
    });
    expect(summary.humanIntervention.decisions).toHaveLength(1);
    expect(summary.humanIntervention.decisions[0].pushOutcome).toMatchObject({
      status: "pushed",
      pushedCommitSha: "new-head-sha-42",
    });
  });

  it("reports verification failure separately from success", () => {
    seedPr(db, 43);
    seedVerification(db, {
      prNumber: 43,
      workspaceId: "ws-43",
      overallStatus: "failed",
      createdAt: IN_PERIOD,
    });
    const summary = buildSummary(db);
    expect(summary.repairOutcomes.fixesVerified).toBe(0);
    expect(summary.repairOutcomes.fixesFailedVerification).toBe(1);
    expect(summary.repairOutcomes.fixesPushed).toBe(0);
    expect(summary.highlights.failedVerifications).toHaveLength(1);
    expect(summary.highlights.failedVerifications[0]).toMatchObject({
      prNumber: 43,
      overallStatus: "failed",
    });
  });

  it("counts a workflow at the approval gate as awaiting approval, never as pushed", () => {
    seedPr(db, 44);
    seedVerification(db, {
      prNumber: 44,
      workspaceId: "ws-44",
      overallStatus: "passed",
      createdAt: IN_PERIOD,
    });
    seedRun(db, {
      omegaRunId: "run-44",
      prNumber: 44,
      status: "waiting_approval",
      lastTransitionAt: IN_PERIOD,
    });
    seedRunEvent(db, {
      omegaRunId: "run-44",
      eventType: "approval_requested",
      createdAt: IN_PERIOD,
    });

    const summary = buildSummary(db);
    expect(summary.repairOutcomes.approvalsRequested).toBe(1);
    expect(summary.repairOutcomes.fixesAwaitingApproval).toBe(1);
    expect(summary.humanIntervention.waitingForHumanDecision).toBe(1);
    expect(summary.humanIntervention.approvalsGranted).toBe(0);
    expect(summary.repairOutcomes.fixesPushed).toBe(0);
    expect(summary.highlights.pushedFixes).toHaveLength(0);
    expect(summary.humanIntervention.pendingNow).toHaveLength(1);
    expect(summary.humanIntervention.pendingNow[0]).toMatchObject({
      omegaRunId: "run-44",
      prNumber: 44,
      verificationOverallStatus: "passed",
    });
  });

  it("reports approved and rejected decisions with their push outcomes", () => {
    seedPr(db, 45);
    seedPr(db, 46);
    seedRun(db, { omegaRunId: "run-45", prNumber: 45, status: "succeeded" });
    seedRun(db, { omegaRunId: "run-46", prNumber: 46, status: "succeeded" });
    const approvedId = seedApproval(db, {
      omegaRunId: "run-45",
      approvalId: "ap-45",
      prNumber: 45,
      decision: "approved",
      decidedAt: IN_PERIOD,
    });
    const rejectedApprovalId = seedApproval(db, {
      omegaRunId: "run-46",
      approvalId: "ap-46",
      prNumber: 46,
      decision: "rejected",
      decidedAt: IN_PERIOD,
      reason: "looks risky",
    });
    seedPushExecution(db, {
      prNumber: 45,
      workspaceId: "ws-45",
      status: "pushed",
      createdAt: IN_PERIOD,
      approvalRecordId: approvedId,
      pushedCommitSha: "head-45",
    });
    seedPushExecution(db, {
      prNumber: 46,
      workspaceId: "ws-46",
      status: "rejected",
      createdAt: IN_PERIOD,
      approvalRecordId: rejectedApprovalId,
      errorMessage: "push declined by guard",
    });

    const summary = buildSummary(db);
    expect(summary.humanIntervention.approvalsGranted).toBe(1);
    expect(summary.humanIntervention.approvalsRejected).toBe(1);
    expect(summary.repairOutcomes.fixesPushed).toBe(1);
    expect(summary.repairOutcomes.pushesRejected).toBe(1);
    const rejected = summary.humanIntervention.decisions.find(
      (item) => item.decision === "rejected"
    );
    expect(rejected?.reason).toBe("looks risky");
    expect(rejected?.pushOutcome).toMatchObject({
      status: "rejected",
      errorMessage: "push declined by guard",
    });
  });

  it("reports failed workflows and reliability signals", () => {
    seedPr(db, 47);
    seedRun(db, {
      omegaRunId: "run-47",
      prNumber: 47,
      status: "failed",
      completedAt: IN_PERIOD,
      lastErrorMessage: "coding worker crashed",
    });
    seedRunEvent(db, {
      omegaRunId: "run-47",
      eventType: "workflow_interrupted",
      createdAt: IN_PERIOD,
    });
    db.prepare(
      `INSERT INTO runner_jobs (
         job_key, job_type, pr_number, head_sha, status, attempts,
         max_attempts, available_at, last_error, created_at, updated_at, completed_at
       ) VALUES ('k47', 'pr_fix_workflow', 47, 'sha-47', 'exhausted', 2,
                 2, ?, 'budget exceeded', ?, ?, ?)`
    ).run(PERIOD_START, IN_PERIOD, IN_PERIOD, IN_PERIOD);
    db.prepare(
      `INSERT INTO monitoring_runs (agent, status, started_at, completed_at, error_message)
       VALUES ('pr-monitor', 'failed', ?, ?, 'github unreachable')`
    ).run(IN_PERIOD, IN_PERIOD);

    const summary = buildSummary(db);
    expect(summary.repairOutcomes.failedWorkflows).toBe(1);
    expect(summary.highlights.failedWorkflows).toHaveLength(1);
    expect(summary.highlights.failedWorkflows[0]).toMatchObject({
      omegaRunId: "run-47",
      lastErrorMessage: "coding worker crashed",
    });
    expect(summary.reliability.runnerJobsCreated).toBe(1);
    expect(summary.reliability.runnerJobsExhausted).toBe(1);
    expect(summary.reliability.runnerJobRetries).toBe(1);
    expect(summary.reliability.recoveryEvents.workflowInterrupted).toBe(1);
    expect(summary.reliability.monitoringRunFailures).toBe(1);
    expect(summary.reliability.lastSystemError).toMatchObject({
      source: "monitoring_runs",
      message: "github unreachable",
    });
  });
});

describe("generateNightlyReport — idempotency and metadata", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createDatabase(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  it("creates once and returns the existing report on repeats", () => {
    const first = generateNightlyReport({
      db,
      reportDate: "2026-12-20",
      timezone: "UTC",
      nowIso: "2026-12-21T01:00:00.000Z",
      source: "runner",
    });
    expect(first.created).toBe(true);
    expect(first.record).toMatchObject({
      reportDate: "2026-12-20",
      timezone: "UTC",
      periodStart: "2026-12-20T00:00:00.000Z",
      periodEnd: "2026-12-21T00:00:00.000Z",
      generatedAt: "2026-12-21T01:00:00.000Z",
      generationSource: "runner",
    });

    const second = generateNightlyReport({
      db,
      reportDate: "2026-12-20",
      timezone: "UTC",
      nowIso: "2026-12-21T05:00:00.000Z",
      source: "manual",
    });
    expect(second.created).toBe(false);
    expect(second.record.id).toBe(first.record.id);
    expect(second.record.generatedAt).toBe("2026-12-21T01:00:00.000Z");

    const repo = new NightlyReportsRepository(db);
    expect(repo.count()).toBe(1);
    expect(repo.findByDate("2026-12-20")?.id).toBe(first.record.id);
    expect(repo.findById(first.record.id)?.reportDate).toBe("2026-12-20");
  });

  it("rejects invalid report dates", () => {
    expect(() =>
      generateNightlyReport({ db, reportDate: "2026-13-40", timezone: "UTC" })
    ).toThrow(/Invalid report date/);
  });

  it("stores the timezone-aware period on the report row", () => {
    const { record } = generateNightlyReport({
      db,
      reportDate: "2026-12-20",
      timezone: "Asia/Kolkata",
      nowIso: "2026-12-21T01:00:00.000Z",
    });
    expect(record.periodStart).toBe("2026-12-19T18:30:00.000Z");
    expect(record.periodEnd).toBe("2026-12-20T18:30:00.000Z");
  });
});

describe("ensureRecentReports — missed-schedule backfill", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createDatabase(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  it("backfills missing completed days, skips existing, and never reports today", () => {
    const first = ensureRecentReports({
      db,
      nowIso: "2026-12-22T02:00:00.000Z",
      lookbackDays: 3,
      source: "runner",
      config: { ...makeConfig(), reportTimezone: "UTC" },
    });
    expect(first.createdDates).toEqual(["2026-12-19", "2026-12-20", "2026-12-21"]);
    expect(first.errors).toEqual([]);

    // Second run with the same clock is a no-op.
    const second = ensureRecentReports({
      db,
      nowIso: "2026-12-22T02:00:00.000Z",
      lookbackDays: 3,
      source: "runner",
      config: { ...makeConfig(), reportTimezone: "UTC" },
    });
    expect(second.createdDates).toEqual([]);

    // A day later, only the newly completed day is generated.
    const third = ensureRecentReports({
      db,
      nowIso: "2026-12-23T02:00:00.000Z",
      lookbackDays: 3,
      source: "runner",
      config: { ...makeConfig(), reportTimezone: "UTC" },
    });
    expect(third.createdDates).toEqual(["2026-12-22"]);
    expect(new NightlyReportsRepository(db).count()).toBe(4);
  });

  it("respects the reporting timezone when deciding completed days", () => {
    // 2027-01-01T04:00Z is 2026-12-31 23:30 in New York, so the most recent
    // completed day there is 2026-12-30 — not 2026-12-31.
    const result = ensureRecentReports({
      db,
      nowIso: "2027-01-01T04:00:00.000Z",
      lookbackDays: 1,
      source: "runner",
      config: { ...makeConfig(), reportTimezone: "America/New_York" },
    });
    expect(result.createdDates).toEqual(["2026-12-30"]);
    const repo = new NightlyReportsRepository(db);
    expect(repo.findByDate("2026-12-31")).toBeNull();
    expect(repo.findByDate("2026-12-30")?.timezone).toBe("America/New_York");
  });
});

describe("SupervisedRunner nightly reporting hook", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createDatabase(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  it("generates missing nightly reports from a normal poll cycle", async () => {
    const clock = new FakeClock("2026-12-22T02:00:00.000Z");
    const generated: string[][] = [];
    const runner = new SupervisedRunner({
      db,
      config: { ...makeConfig(), reportTimezone: "UTC" },
      clock,
      logger: new RunnerLogger(),
      instanceId: "test-instance",
      sync: async () => undefined,
      workflowRunner: async () => {
        throw new Error("workflowRunner must not be invoked in this test");
      },
      diskGuard: null,
      workspaceGc: null,
      registerSignals: false,
      onCycleComplete: () => {
        const result = ensureRecentReports({
          db,
          nowIso: clock.now(),
          lookbackDays: 3,
          source: "runner",
          config: { ...makeConfig(), reportTimezone: "UTC" },
        });
        generated.push(result.createdDates);
      },
    });

    await runner.runCycle();
    expect(generated).toHaveLength(1);
    expect(generated[0]).toEqual(["2026-12-19", "2026-12-20", "2026-12-21"]);

    // A following cycle must not duplicate anything.
    await runner.runCycle();
    expect(generated[1]).toEqual([]);
    expect(new NightlyReportsRepository(db).count()).toBe(3);
  });
});

describe("nightly report API routes", () => {
  let tmpDir: string;
  let dbPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-reports-"));
    dbPath = path.join(tmpDir, "test.db");
    process.env.DATABASE_PATH = dbPath;
    process.env.REPORT_TIMEZONE = "UTC";
    process.env.GITHUB_OWNER = "owner";
    process.env.GITHUB_REPO = "repo";
  });

  afterEach(() => {
    closeDb();
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("generates idempotently, lists, and fetches details", async () => {
    const { POST: postGenerate } = await import(
      "@/app/api/nightly-reports/generate/route"
    );
    const { GET: getReports } = await import("@/app/api/nightly-reports/route");
    const { GET: getReport } = await import(
      "@/app/api/nightly-reports/[reportId]/route"
    );

    const request = (body: unknown) =>
      new NextRequest("http://localhost/api/nightly-reports/generate", {
        method: "POST",
        body: JSON.stringify(body),
      });

    const first = await postGenerate(request({ date: "2026-12-20" }));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.created).toBe(true);
    expect(firstBody.report.reportDate).toBe("2026-12-20");

    const second = await postGenerate(request({ date: "2026-12-20" }));
    const secondBody = await second.json();
    expect(secondBody.created).toBe(false);
    expect(secondBody.report.id).toBe(firstBody.report.id);

    const listResponse = await getReports(
      new NextRequest("http://localhost/api/nightly-reports")
    );
    const listBody = await listResponse.json();
    expect(listBody.reports).toHaveLength(1);
    expect(listBody.reports[0].reportDate).toBe("2026-12-20");

    const detailResponse = await getReport(
      new NextRequest(`http://localhost/api/nightly-reports/${firstBody.report.id}`),
      { params: { reportId: String(firstBody.report.id) } }
    );
    expect(detailResponse.status).toBe(200);
    const detailBody = await detailResponse.json();
    expect(detailBody.report.summary.version).toBe(1);
    expect(detailBody.report.summary.repairOutcomes.fixesPushed).toBe(0);

    const missing = await getReport(
      new NextRequest("http://localhost/api/nightly-reports/999999"),
      { params: { reportId: "999999" } }
    );
    expect(missing.status).toBe(404);
  });

  it("refuses dates that have not completed yet", async () => {
    const { POST: postGenerate } = await import(
      "@/app/api/nightly-reports/generate/route"
    );
    const response = await postGenerate(
      new NextRequest("http://localhost/api/nightly-reports/generate", {
        method: "POST",
        body: JSON.stringify({ date: "2999-01-01" }),
      })
    );
    expect(response.status).toBe(400);
  });

  it("defaults to the most recent completed day when no date is given", async () => {
    const { POST: postGenerate } = await import(
      "@/app/api/nightly-reports/generate/route"
    );
    const response = await postGenerate(
      new NextRequest("http://localhost/api/nightly-reports/generate", {
        method: "POST",
        body: "{}",
      })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    const expected = mostRecentCompletedReportDate(Date.now(), "UTC");
    expect(body.report.reportDate).toBe(expected);
  });

  it("exposes decided approvals with push outcomes via the dashboard helper", async () => {
    const { getDb } = await import("@/db/client");
    const { getApprovalDecisionHistory } = await import(
      "@/lib/dashboard/data"
    );
    const db = getDb(dbPath);
    seedPr(db, 51, { title: "Decided PR" });
    seedRun(db, {
      omegaRunId: "run-51",
      prNumber: 51,
      status: "succeeded",
      completedAt: IN_PERIOD,
    });
    const approvalId = seedApproval(db, {
      omegaRunId: "run-51",
      approvalId: "ap-51",
      prNumber: 51,
      decision: "approved",
      decidedAt: IN_PERIOD,
      approvedBy: "bob",
    });
    seedPushExecution(db, {
      prNumber: 51,
      workspaceId: "ws-51",
      status: "pushed",
      createdAt: IN_PERIOD,
      approvalRecordId: approvalId,
      pushedCommitSha: "head-51",
    });

    const history = getApprovalDecisionHistory(10);
    expect(history).toHaveLength(1);
    expect(history[0].approval.decision).toBe("approved");
    expect(history[0].prTitle).toBe("Decided PR");
    expect(history[0].pushOutcome).toMatchObject({
      status: "pushed",
      pushedCommitSha: "head-51",
    });
  });
});