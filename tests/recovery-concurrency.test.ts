import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "../src/db/client";
import {
  OrchestrationLeaseRepository,
  RECONCILIATION_LEASE_SCOPE,
} from "../src/db/repositories/orchestration-leases";
import { OrchestrationRunsRepository } from "../src/db/repositories/orchestration-runs";
import { PullRequestsRepository } from "../src/db/repositories/pull-requests";
import { PushIntentsRepository } from "../src/db/repositories/push-intents";
import { PushRecordsRepository } from "../src/db/repositories/push-records";
import { FakeClock } from "../src/lib/recovery/clock";
import { createPushIntentKey } from "../src/lib/recovery/ids";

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

describe("concurrency-safe recovery repositories", () => {
  it("transitions only when the expected status and owner still match", () => {
    const db = freshDb();
    const repo = new OrchestrationRunsRepository(db);
    const now = new FakeClock("2026-12-20T10:00:00.000Z");

    repo.createIfMissing({
      omegaRunId: "omega-cas",
      status: "queued",
      now: now.now(),
      instanceId: "instance-a",
    });

    const first = repo.transitionIf({
      omegaRunId: "omega-cas",
      expectedStatus: "queued",
      toStatus: "running",
      eventType: "workflow_started",
      now: now.now(),
      instanceId: "instance-a",
      heartbeatAt: now.now(),
      leaseExpiresAt: "2026-12-20T10:01:00.000Z",
    });
    expect(first.ok).toBe(true);

    const staleTransition = repo.transitionIf({
      omegaRunId: "omega-cas",
      expectedStatus: "queued",
      toStatus: "failed",
      eventType: "workflow_failed",
      now: now.now(),
    });
    expect(staleTransition).toMatchObject({ ok: false, reason: "status_mismatch" });

    const wrongOwner = repo.transitionIf({
      omegaRunId: "omega-cas",
      expectedStatus: "running",
      toStatus: "waiting_approval",
      eventType: "approval_requested",
      now: now.now(),
      requireInstanceId: "instance-b",
    });
    expect(wrongOwner).toMatchObject({ ok: false, reason: "owner_mismatch" });

    const rightOwner = repo.transitionIf({
      omegaRunId: "omega-cas",
      expectedStatus: "running",
      toStatus: "waiting_approval",
      eventType: "approval_requested",
      now: now.now(),
      requireInstanceId: "instance-a",
      eventDedupeKey: "approval:omega-cas",
    });
    expect(rightOwner.ok).toBe(true);

    const duplicateEvent = repo.recordEvent({
      omegaRunId: "omega-cas",
      eventType: "approval_requested",
      dedupeKey: "approval:omega-cas",
      now: now.now(),
    });
    const events = repo.listEvents("omega-cas").filter(
      (event) => event.eventType === "approval_requested"
    );
    expect(events).toHaveLength(1);
    expect(duplicateEvent.id).toBe(events[0].id);
  });

  it("renews only an owned, unexpired execution lease", () => {
    const db = freshDb();
    const repo = new OrchestrationRunsRepository(db);
    const clock = new FakeClock("2026-12-20T11:00:00.000Z");

    repo.createIfMissing({
      omegaRunId: "omega-lease",
      status: "running",
      now: clock.now(),
      instanceId: "instance-a",
      leaseExpiresAt: "2026-12-20T11:01:00.000Z",
    });

    clock.advance(30_000);
    expect(
      repo.renewExecutionLease({
        omegaRunId: "omega-lease",
        instanceId: "instance-b",
        now: clock.now(),
        leaseExpiresAt: "2026-12-20T11:02:00.000Z",
      })
    ).toBe(false);

    expect(
      repo.renewExecutionLease({
        omegaRunId: "omega-lease",
        instanceId: "instance-a",
        now: clock.now(),
        leaseExpiresAt: "2026-12-20T11:02:00.000Z",
      })
    ).toBe(true);
    expect(repo.findByOmegaRunId("omega-lease")?.leaseExpiresAt).toBe(
      "2026-12-20T11:02:00.000Z"
    );
  });

  it("acquires the reconciliation lease atomically and only after expiry", () => {
    const db = freshDb();
    const leases = new OrchestrationLeaseRepository(db);
    const clock = new FakeClock("2026-12-20T12:00:00.000Z");

    const first = leases.acquire({
      ownerId: "instance-a",
      now: clock.now(),
      leaseMs: 60_000,
    });
    expect(first.acquired).toBe(true);
    if (first.acquired) {
      expect(first.lease.scope).toBe(RECONCILIATION_LEASE_SCOPE);
      expect(first.lease.expiresAt).toBe("2026-12-20T12:01:00.000Z");
    }

    const second = leases.acquire({
      ownerId: "instance-b",
      now: clock.now(),
      leaseMs: 60_000,
    });
    if (second.acquired) {
      throw new Error("Expected the active reconciliation lease to block acquisition");
    }
    expect(second.current?.ownerId).toBe("instance-a");

    expect(
      leases.renew({
        ownerId: "instance-b",
        now: clock.now(),
        leaseMs: 60_000,
      })
    ).toBe(false);
    expect(
      leases.renew({
        ownerId: "instance-a",
        now: clock.now(),
        leaseMs: 120_000,
      })
    ).toBe(true);
    expect(leases.find(RECONCILIATION_LEASE_SCOPE)?.expiresAt).toBe(
      "2026-12-20T12:02:00.000Z"
    );

    expect(leases.release(RECONCILIATION_LEASE_SCOPE, "instance-b")).toBe(false);
    clock.advance(120_001);
    const third = leases.acquire({
      ownerId: "instance-b",
      now: clock.now(),
      leaseMs: 60_000,
    });
    if (!third.acquired) {
      throw new Error("Expected the expired reconciliation lease to be acquired");
    }
    expect(third.lease.ownerId).toBe("instance-b");
  });

  it("deduplicates push executions by intent key", () => {
    const db = freshDb();
    const intents = new PushIntentsRepository(db);
    const pushRecords = new PushRecordsRepository(db);
    new PullRequestsRepository(db).upsert({
      githubPrId: 420,
      prNumber: 42,
      owner: "owner",
      repo: "repo",
      title: "PR 42",
      description: null,
      author: "author",
      authorAvatarUrl: null,
      headBranch: "fix/42",
      baseBranch: "main",
      headSha: "sha-base",
      url: "https://github.com/owner/repo/pull/42",
      state: "open",
      createdAt: "2026-12-20T12:00:00.000Z",
      updatedAt: "2026-12-20T12:00:00.000Z",
      syncedAt: "2026-12-20T12:00:00.000Z",
    });
    const intentKey = createPushIntentKey({
      omegaRunId: "omega-push",
      approvalId: "github-push-approval",
      prNumber: 42,
      workspaceId: "ws-42",
      originalHeadSha: "sha-base",
    });

    const intent = intents.createIfMissing({
      intentKey,
      omegaRunId: "omega-push",
      approvalId: "github-push-approval",
      prNumber: 42,
      workspaceId: "ws-42",
      headBranch: "fix/42",
      baseBranch: "main",
      originalHeadSha: "sha-base",
      modifiedFiles: ["src/a.ts"],
      autonomous: false,
    });
    expect(intents.createIfMissing({
      intentKey,
      omegaRunId: "omega-push",
      approvalId: "github-push-approval",
      prNumber: 42,
      workspaceId: "ws-42",
      headBranch: "fix/42",
      baseBranch: "main",
      originalHeadSha: "sha-base",
      modifiedFiles: ["src/a.ts"],
      autonomous: false,
    }).id).toBe(intent.id);

    const baseExecution = {
      prNumber: 42,
      workspaceId: "ws-42",
      omegaRunId: "omega-push",
      headBranch: "fix/42",
      baseBranch: "main",
      originalHeadSha: "sha-base",
      pushedCommitSha: "sha-pushed",
      status: "pushed" as const,
      autonomous: false,
      commitMessage: "fix",
      modifiedFiles: ["src/a.ts"],
      intentKey,
    };
    const first = pushRecords.recordExecution(baseExecution);
    const second = pushRecords.recordExecution(baseExecution);
    expect(second.id).toBe(first.id);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM push_executions").get()
    ).toEqual({ count: 1 });

    expect(intents.markPushed({
      intentKey,
      observedRemoteHeadSha: "sha-pushed",
    })).toBe(true);
    expect(intents.findByKey(intentKey)?.status).toBe("pushed");
  });
});
