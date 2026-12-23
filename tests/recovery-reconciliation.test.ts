import type {
  AgentWorkflowRunStatus,
  WorkflowRunRecord,
  WorkflowRunStore,
} from "@future-agi/omega-core";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase } from "../src/db/client";
import { OrchestrationLeaseRepository } from "../src/db/repositories/orchestration-leases";
import { OrchestrationRunsRepository } from "../src/db/repositories/orchestration-runs";
import { PullRequestsRepository } from "../src/db/repositories/pull-requests";
import { PushIntentsRepository } from "../src/db/repositories/push-intents";
import { PushRecordsRepository } from "../src/db/repositories/push-records";
import { FakeClock } from "../src/lib/recovery/clock";
import { createPushIntentKey } from "../src/lib/recovery/ids";
import {
  reconcileOrchestrationRuns,
  type ReconciliationReport,
} from "../src/lib/recovery/reconciliation";

const NOW = "2026-12-20T18:00:00.000Z";
const EXPIRED = "2026-12-20T17:59:00.000Z";
const FRESH = "2026-12-20T18:02:00.000Z";

const openDatabases: Database.Database[] = [];

function freshDb(): Database.Database {
  const db = createDatabase(":memory:");
  openDatabases.push(db);
  return db;
}

afterEach(() => {
  while (openDatabases.length > 0) {
    openDatabases.pop()?.close();
  }
});

function omegaRecord(
  id: string,
  status: AgentWorkflowRunStatus,
  options: { parentId?: string; resultRunId?: string } = {}
): WorkflowRunRecord {
  return {
    id,
    workflowId: "pr-nightwatch",
    traceId: `trace-${id}`,
    status,
    createdAt: "2026-12-20T17:58:00.000Z",
    updatedAt: NOW,
    startedAt: "2026-12-20T17:58:00.000Z",
    endedAt: NOW,
    workflow: { id: "pr-nightwatch" },
    input: {
      input: { prNumber: 7 },
      metadata: options.parentId ? { omegaRunId: options.parentId } : {},
    },
    run: {
      id,
      workflowId: "pr-nightwatch",
      status,
      startedAt: "2026-12-20T17:58:00.000Z",
      endedAt: NOW,
      steps: options.resultRunId
        ? [{ nodeId: "github_push", output: { resultRunId: options.resultRunId } }]
        : [],
      checkpoints: [],
      output: {},
    },
    streamEvents: [],
    ...(options.parentId ? { metadata: { resumedFromRunId: options.parentId } } : {}),
  } as unknown as WorkflowRunRecord;
}

function fakeStore(records: WorkflowRunRecord[]): Pick<WorkflowRunStore, "list" | "get"> {
  return {
    list: vi.fn(async () => records),
    get: vi.fn(async (id: string) => records.find((record) => record.id === id)),
  };
}

function reconcile(
  db: Database.Database,
  store: Pick<WorkflowRunStore, "list" | "get">,
  overrides: Partial<Parameters<typeof reconcileOrchestrationRuns>[0]> = {}
): Promise<ReconciliationReport> {
  return reconcileOrchestrationRuns({
    db,
    mode: "write",
    store,
    clock: new FakeClock(NOW),
    ownerId: "reconciler-a",
    config: {
      omegaRunStorePath: "/unused/workflow-runs.json",
      reconciliationLeaseMs: 60_000,
      reconciliationMissingRunPolicy: "interrupted",
    },
    ...overrides,
  });
}

function seedPullRequest(db: Database.Database): void {
  new PullRequestsRepository(db).upsert({
    githubPrId: 700,
    prNumber: 7,
    owner: "owner",
    repo: "repo",
    title: "PR 7",
    description: null,
    author: "author",
    authorAvatarUrl: null,
    headBranch: "fix/7",
    baseBranch: "main",
    headSha: "sha-base",
    url: "https://github.com/owner/repo/pull/7",
    state: "open",
    createdAt: NOW,
    updatedAt: NOW,
    syncedAt: NOW,
  });
}

describe("reconciliation service", () => {
  it("leaves a freshly leased running run untouched", async () => {
    const db = freshDb();
    const runs = new OrchestrationRunsRepository(db);
    runs.createIfMissing({
      omegaRunId: "omega-active",
      status: "running",
      now: NOW,
      instanceId: "worker-a",
      leaseExpiresAt: FRESH,
    });
    const before = runs.listEvents("omega-active").length;

    const report = await reconcile(db, fakeStore([]));

    expect(report.findings).toMatchObject([
      { runId: "omega-active", action: "leave_running", changed: false },
    ]);
    expect(runs.findByOmegaRunId("omega-active")?.status).toBe("running");
    expect(runs.listEvents("omega-active")).toHaveLength(before);
  });

  it("dry-runs terminal reconciliation without writing, then finalizes idempotently", async () => {
    const db = freshDb();
    const runs = new OrchestrationRunsRepository(db);
    runs.createIfMissing({
      omegaRunId: "omega-original",
      status: "running",
      now: NOW,
      instanceId: "dead-worker",
      leaseExpiresAt: EXPIRED,
    });
    const store = fakeStore([
      omegaRecord("omega-original", "waiting", {}),
      omegaRecord("omega-continuation", "succeeded", { parentId: "omega-original" }),
    ]);

    const dry = await reconcile(db, store, { mode: "dry-run" });
    expect(dry.findings[0]).toMatchObject({
      action: "finalize",
      toStatus: "succeeded",
      resultRunId: "omega-continuation",
    });
    expect(runs.findByOmegaRunId("omega-original")?.status).toBe("running");

    const write = await reconcile(db, store);
    const indexed = runs.findByOmegaRunId("omega-original");
    expect(indexed?.status).toBe("succeeded");
    expect(indexed?.resultOmegaRunId).toBe("omega-continuation");
    expect(
      runs.listEvents("omega-original").filter((event) => event.eventType === "workflow_completed")
    ).toHaveLength(1);

    const repeat = await reconcile(db, store);
    expect(repeat.findings[0]).toMatchObject({ action: "leave_terminal" });
    expect(
      runs.listEvents("omega-original").filter((event) => event.eventType === "workflow_completed")
    ).toHaveLength(1);
  });

  it("preserves waiting approval and never auto-resumes it", async () => {
    const db = freshDb();
    const runs = new OrchestrationRunsRepository(db);
    runs.createIfMissing({ omegaRunId: "omega-waiting", status: "waiting_approval", now: NOW });

    const preserved = await reconcile(
      db,
      fakeStore([omegaRecord("omega-waiting", "waiting")])
    );
    expect(preserved.findings[0]).toMatchObject({
      action: "leave_waiting",
      toStatus: "waiting_approval",
    });
    expect(runs.findByOmegaRunId("omega-waiting")?.status).toBe("waiting_approval");

    const stale = await reconcile(db, fakeStore([]));
    expect(stale.findings[0]).toMatchObject({ action: "mark_stale", toStatus: "stale" });
    expect(runs.findByOmegaRunId("omega-waiting")?.status).toBe("stale");
    expect(
      runs.listEvents("omega-waiting").filter((event) => event.eventType === "marked_stale")
    ).toHaveLength(1);
  });

  it("backfills orphan Omega records without executing them", async () => {
    const db = freshDb();
    const runs = new OrchestrationRunsRepository(db);
    const store = fakeStore([omegaRecord("omega-orphan", "succeeded")]);

    const first = await reconcile(db, store);
    expect(first.findings).toMatchObject([
      { runId: "omega-orphan", action: "backfill", toStatus: "succeeded" },
    ]);
    expect(runs.findByOmegaRunId("omega-orphan")?.status).toBe("succeeded");

    const second = await reconcile(db, store);
    expect(second.findings).toMatchObject([
      { runId: "omega-orphan", action: "leave_terminal", changed: false },
    ]);
    expect(runs.listEvents("omega-orphan")).toHaveLength(1);
  });

  it("resolves a pending push intent only from a matching approved remote commit", async () => {
    const db = freshDb();
    seedPullRequest(db);
    const runs = new OrchestrationRunsRepository(db);
    runs.createIfMissing({
      omegaRunId: "omega-push",
      status: "running",
      now: NOW,
      instanceId: "dead-worker",
      leaseExpiresAt: EXPIRED,
    });
    const pushRecords = new PushRecordsRepository(db);
    const approval = pushRecords.recordApproval({
      omegaRunId: "omega-push",
      approvalId: "approval-push",
      prNumber: 7,
      workspaceId: "ws-7",
      headBranch: "fix/7",
      baseBranch: "main",
      headSha: "sha-base",
      decision: "approved",
      decidedAt: NOW,
    });
    const intents = new PushIntentsRepository(db);
    const intentKey = createPushIntentKey({
      omegaRunId: "omega-push",
      approvalId: approval.approvalId,
      prNumber: 7,
      workspaceId: "ws-7",
      originalHeadSha: "sha-base",
    });
    const intent = intents.createIfMissing({
      intentKey,
      omegaRunId: "omega-push",
      approvalId: approval.approvalId,
      approvalRecordId: approval.id,
      prNumber: 7,
      workspaceId: "ws-7",
      headBranch: "fix/7",
      baseBranch: "main",
      originalHeadSha: "sha-base",
      modifiedFiles: ["src/a.ts"],
      autonomous: false,
      now: NOW,
    });
    intents.recordLocalCommit(intentKey, "sha-local");
    const remoteHeadReader = vi.fn(async () => "sha-local");

    const report = await reconcile(db, fakeStore([]), { remoteHeadReader });

    expect(remoteHeadReader).toHaveBeenCalledTimes(1);
    expect(report.findings[0]).toMatchObject({
      action: "resolve_push_intent",
      toStatus: "succeeded",
    });
    expect(runs.findByOmegaRunId("omega-push")?.status).toBe("succeeded");
    expect(intents.findByKey(intent.intentKey)?.status).toBe("pushed");
    const executions = pushRecords.listExecutionsByOmegaRunId("omega-push");
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject({
      status: "pushed",
      pushedCommitSha: "sha-local",
      intentKey,
    });

    const repeat = await reconcile(db, fakeStore([]), { remoteHeadReader });
    expect(repeat.findings[0]).toMatchObject({ action: "leave_terminal" });
    expect(pushRecords.listExecutionsByOmegaRunId("omega-push")).toHaveLength(1);
  });

  it("marks a mismatched remote push intent for manual review without creating an audit", async () => {
    const db = freshDb();
    seedPullRequest(db);
    const runs = new OrchestrationRunsRepository(db);
    runs.createIfMissing({
      omegaRunId: "omega-mismatch",
      status: "running",
      now: NOW,
      instanceId: "dead-worker",
      leaseExpiresAt: EXPIRED,
    });
    const pushRecords = new PushRecordsRepository(db);
    const approval = pushRecords.recordApproval({
      omegaRunId: "omega-mismatch",
      approvalId: "approval-mismatch",
      prNumber: 7,
      workspaceId: "ws-7",
      headBranch: "fix/7",
      baseBranch: "main",
      headSha: "sha-base",
      decision: "approved",
      decidedAt: NOW,
    });
    const intents = new PushIntentsRepository(db);
    const intentKey = createPushIntentKey({
      omegaRunId: "omega-mismatch",
      approvalId: approval.approvalId,
      prNumber: 7,
      workspaceId: "ws-7",
      originalHeadSha: "sha-base",
    });
    intents.createIfMissing({
      intentKey,
      omegaRunId: "omega-mismatch",
      approvalId: approval.approvalId,
      approvalRecordId: approval.id,
      prNumber: 7,
      workspaceId: "ws-7",
      headBranch: "fix/7",
      baseBranch: "main",
      originalHeadSha: "sha-base",
      modifiedFiles: [],
      autonomous: false,
      now: NOW,
    });
    intents.recordLocalCommit(intentKey, "sha-local");

    const report = await reconcile(db, fakeStore([]), {
      remoteHeadReader: vi.fn(async () => "sha-someone-else"),
    });

    expect(report.findings[0]).toMatchObject({
      action: "mark_interrupted",
      toStatus: "interrupted",
    });
    expect(intents.findByKey(intentKey)?.status).toBe("manual_review");
    expect(pushRecords.listExecutionsByOmegaRunId("omega-mismatch")).toHaveLength(0);
  });

  it("refuses a write reconcile while another process holds the global lease", async () => {
    const db = freshDb();
    const runs = new OrchestrationRunsRepository(db);
    runs.createIfMissing({
      omegaRunId: "omega-lease-held",
      status: "running",
      now: NOW,
      instanceId: "dead-worker",
      leaseExpiresAt: EXPIRED,
    });
    new OrchestrationLeaseRepository(db).acquire({
      ownerId: "other-reconciler",
      now: NOW,
      leaseMs: 60_000,
    });

    const report = await reconcile(db, fakeStore([]));

    expect(report.leaseAcquired).toBe(false);
    expect(report.findings).toHaveLength(0);
    expect(report.errors.join(" ")).toContain("other-reconciler");
    expect(runs.findByOmegaRunId("omega-lease-held")?.status).toBe("running");
  });
});
