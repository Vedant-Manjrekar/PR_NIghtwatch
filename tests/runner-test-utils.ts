import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createDatabase } from "../src/db/client";
import { loadConfig, type AppConfig } from "../src/config/env";
import { CiChecksRepository } from "../src/db/repositories/ci-checks";
import { OrchestrationRunsRepository } from "../src/db/repositories/orchestration-runs";
import { PullRequestsRepository } from "../src/db/repositories/pull-requests";
import { PushIntentsRepository } from "../src/db/repositories/push-intents";
import { PushRecordsRepository } from "../src/db/repositories/push-records";
import type { Clock } from "../src/lib/recovery/clock";
import { FakeClock as FakeClockImpl } from "../src/lib/recovery/clock";
import { DiskGuard } from "../src/lib/runner/disk-guard";
import { RunnerJobQueue } from "../src/lib/runner/job-queue";
import { RunnerLogger, MemoryLogSink } from "../src/lib/runner/structured-logger";
import { SupervisedRunner } from "../src/lib/runner/runner";
import type { RunnerJob } from "../src/lib/runner/types";
import type { WorkspaceGarbageCollector } from "../src/lib/runner/workspace-gc";

export function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return { ...loadConfig({}), ...overrides };
}

export function createTmpDir(prefix = "pr-nightwatch-runner-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Sleep that advances a FakeClock and yields to pending microtasks. */
export function fakeSleep(
  clock: FakeClockImpl
): (ms: number) => Promise<void> {
  return async (ms: number) => {
    if (ms > 0) {
      clock.advance(ms);
    }
    await new Promise((resolve) => setImmediate(resolve));
  };
}

export interface SeedPrOptions {
  headBranch?: string;
  baseBranch?: string;
  state?: string;
  title?: string;
}

export function seedOpenPr(
  db: Database.Database,
  prNumber: number,
  headSha: string,
  options: SeedPrOptions = {}
): void {
  const repo = new PullRequestsRepository(db);
  const now = "2026-12-20T00:00:00.000Z";
  repo.upsert({
    githubPrId: 1000 + prNumber,
    prNumber,
    owner: "Vedant-Manjrekar",
    repo: "Task_Flow_API",
    title: options.title ?? `PR ${prNumber}`,
    description: null,
    author: "contributor",
    authorAvatarUrl: null,
    headBranch: options.headBranch ?? `fix/pr-${prNumber}`,
    baseBranch: options.baseBranch ?? "main",
    headSha,
    url: `https://github.com/Vedant-Manjrekar/Task_Flow_API/pull/${prNumber}`,
    state: options.state ?? "open",
    createdAt: now,
    updatedAt: now,
    syncedAt: now,
  });
}

export function seedCiChecks(
  db: Database.Database,
  prNumber: number,
  headSha: string,
  overall: "failing" | "passing" | "pending"
): void {
  const repo = new CiChecksRepository(db);
  const now = "2026-12-20T00:00:00.000Z";
  const conclusion =
    overall === "failing" ? "failure" : overall === "passing" ? "success" : null;
  repo.replaceForPrCommit(prNumber, headSha, [
    {
      prNumber,
      githubCheckId: 500 + prNumber,
      headSha,
      name: "build",
      appName: "github-actions",
      appSlug: null,
      checkKind: "ci",
      status: overall === "pending" ? "in_progress" : "completed",
      conclusion,
      normalizedStatus: overall,
      detailsUrl: null,
      startedAt: now,
      completedAt: overall === "pending" ? null : now,
      syncedAt: now,
    },
  ]);
}

export function seedFailingPr(
  db: Database.Database,
  prNumber: number,
  headSha = `sha-${prNumber}`,
  options: SeedPrOptions = {}
): void {
  seedOpenPr(db, prNumber, headSha, options);
  seedCiChecks(db, prNumber, headSha, "failing");
}

export function seedWaitingApprovalRun(
  db: Database.Database,
  prNumber: number,
  omegaRunId: string,
  clock: Clock
): void {
  const repo = new OrchestrationRunsRepository(db);
  repo.createIfMissing({
    omegaRunId,
    workflowId: "pr-nightwatch-orchestration",
    prNumber,
    findingIndex: 0,
    runStorePath: null,
    status: "waiting_approval",
    now: clock.now(),
    eventType: "approval_requested",
    eventMessage: "Seeded waiting_approval run for test",
    eventDedupeKey: `approval_requested:${omegaRunId}`,
  });
}

export function seedPendingPushIntent(
  db: Database.Database,
  prNumber: number,
  workspaceId: string,
  headSha: string
): void {
  const repo = new PushIntentsRepository(db);
  repo.createIfMissing({
    intentKey: `seed-intent-${prNumber}-${workspaceId}`,
    omegaRunId: `seed-run-${prNumber}`,
    prNumber,
    workspaceId,
    headBranch: `fix/pr-${prNumber}`,
    baseBranch: "main",
    originalHeadSha: headSha,
    modifiedFiles: ["src/example.ts"],
    autonomous: false,
  });
}

export function seedPushApproval(
  db: Database.Database,
  omegaRunId: string,
  approvalId: string,
  prNumber: number,
  workspaceId: string | null
): void {
  const repo = new PushRecordsRepository(db);
  repo.recordApproval({
    omegaRunId,
    approvalId,
    prNumber,
    workspaceId,
    headBranch: `fix/pr-${prNumber}`,
    baseBranch: "main",
    headSha: `sha-${prNumber}`,
    decision: "approved",
    approvedBy: "tester",
    reason: "seeded",
  });
}

export function countPushApprovals(db: Database.Database): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM push_approvals")
    .get() as { count: number };
  return row.count;
}

export interface WorkflowCall {
  prNumber: number;
  findingIndex: number;
}

export type WorkflowBehavior =
  | { kind: "waiting"; runIdPrefix?: string }
  | { kind: "succeeded" }
  | { kind: "failed"; message?: string }
  | { kind: "neverResolve" }
  | { kind: "throw"; message?: string };

export interface RunnerHarnessOptions {
  config?: Partial<AppConfig>;
  clock?: FakeClockImpl;
  workflow?: WorkflowBehavior;
  /** Custom workflow behavior overriding `workflow`. */
  workflowRunner?: (input: { prNumber: number }) => Promise<{
    runId: string;
    status: string;
    steps?: ReadonlyArray<{ nodeId: string; status: string; output?: unknown }>;
  }>;
  sync?: () => Promise<unknown>;
  dbPath?: string;
  diskGuard?: DiskGuard | null;
  workspaceGc?: WorkspaceGarbageCollector | null;
  registerSignals?: boolean;
  startHealthServer?: boolean;
}

export interface RunnerHarness {
  runner: SupervisedRunner;
  db: Database.Database;
  dbPath: string;
  clock: FakeClockImpl;
  sink: MemoryLogSink;
  logger: RunnerLogger;
  jobQueue: RunnerJobQueue;
  workflowCalls: WorkflowCall[];
  syncCalls: number;
  tmpDir: string;
  config: AppConfig;
  cleanup(): void;
}

let harnessCounter = 0;

export function buildHarness(options: RunnerHarnessOptions = {}): RunnerHarness {
  harnessCounter += 1;
  const tmpDir = createTmpDir();
  const dbPath = options.dbPath ?? path.join(tmpDir, `runner-${harnessCounter}.db`);
  const db = createDatabase(dbPath);
  const clock = options.clock ?? new FakeClockImpl();
  const config = makeConfig({
    databasePath: dbPath,
    workspacesDir: path.join(tmpDir, "workspaces"),
    omegaRunStorePath: path.join(tmpDir, "workflow-runs.json"),
    ...options.config,
  });
  const sink = new MemoryLogSink();
  const logger = new RunnerLogger({ sink, now: () => clock.now() });
  const jobQueue = new RunnerJobQueue(db);

  const workflowCalls: WorkflowCall[] = [];
  const behavior = options.workflow ?? { kind: "waiting" };
  let runCounter = 0;
  const defaultWorkflowRunner = async (input: { prNumber: number }) => {
    workflowCalls.push({ prNumber: input.prNumber, findingIndex: 0 });
    runCounter += 1;
    switch (behavior.kind) {
      case "waiting":
        return {
          runId: `${behavior.runIdPrefix ?? "run"}-${runCounter}`,
          status: "waiting",
          steps: [],
        };
      case "succeeded":
        return { runId: `run-${runCounter}`, status: "succeeded", steps: [] };
      case "failed":
        throw new Error(behavior.message ?? "workflow failed");
      case "throw":
        throw new Error(behavior.message ?? "workflow threw");
      case "neverResolve":
        return new Promise<{ runId: string; status: string }>(() => undefined);
    }
  };
  const workflowRunner = options.workflowRunner ?? defaultWorkflowRunner;

  let syncCalls = 0;
  const sync =
    options.sync ??
    (async () => {
      syncCalls += 1;
    });

  const diskGuard =
    options.diskGuard === undefined
      ? new DiskGuard({
          dbPath,
          workspacesDir: config.workspacesDir,
          minFreeBytes: config.runnerDiskMinFreeBytes,
          walMaxBytes: config.runnerWalMaxBytes,
          db,
          clock,
          logger,
          statFreeBytes: async () => 50 * 1024 * 1024 * 1024,
          walSizeBytes: () => 0,
          checkpoint: () => undefined,
        })
      : options.diskGuard;

  const runner = new SupervisedRunner({
    db,
    config,
    clock,
    logger,
    instanceId: `test-instance-${harnessCounter}-${process.pid}`,
    sync,
    workflowRunner,
    sleep: fakeSleep(clock),
    jobQueue,
    diskGuard,
    workspaceGc: options.workspaceGc === undefined ? null : options.workspaceGc,
    healthServer: null,
    registerSignals: options.registerSignals ?? false,
  });

  return {
    runner,
    db,
    dbPath,
    clock,
    sink,
    logger,
    jobQueue,
    workflowCalls,
    get syncCalls() {
      return syncCalls;
    },
    tmpDir,
    config,
    cleanup() {
      try {
        db.close();
      } catch {
        // already closed
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

/** Polls a real-timer predicate until true or the timeout expires. */
export async function waitForReal(
  predicate: () => boolean,
  timeoutMs = 2_000,
  intervalMs = 5
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

export function findJobByKey(jobQueue: RunnerJobQueue, jobKey: string): RunnerJob | null {
  return jobQueue.findByKey(jobKey);
}