import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "../src/db/client";
import {
  assertValidOrchestrationTransition,
  OrchestrationRunsRepository,
  type OrchestrationRunStatus,
} from "../src/db/repositories/orchestration-runs";

describe("OrchestrationRunsRepository", () => {
  let db: Database.Database;
  let repo: OrchestrationRunsRepository;

  beforeEach(() => {
    db = createDatabase(":memory:");
    repo = new OrchestrationRunsRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it("accepts approved transitions and rejects invalid ones", () => {
    repo.createIfMissing({
      omegaRunId: "omega-transitions",
      status: "queued",
      now: "2026-12-20T00:00:00.000Z",
    });

    expect(() =>
      assertValidOrchestrationTransition("succeeded", "running")
    ).toThrow(/Invalid orchestration run transition: succeeded -> running/);
    expect(() =>
      repo.transition({
        omegaRunId: "omega-transitions",
        toStatus: "succeeded",
        eventType: "workflow_completed",
        now: "2026-12-20T00:00:01.000Z",
      })
    ).toThrow(/Invalid orchestration run transition: queued -> succeeded/);
    expect(repo.findByOmegaRunId("omega-transitions")?.status).toBe("queued");
    expect(repo.listEvents("omega-transitions")).toHaveLength(1);

    const path: OrchestrationRunStatus[] = [
      "running",
      "waiting_approval",
      "running",
      "succeeded",
    ];
    let now = 1;
    for (const status of path) {
      repo.transition({
        omegaRunId: "omega-transitions",
        toStatus: status,
        eventType: "stage_completed",
        now: `2026-12-20T00:00:${String(now).padStart(2, "0")}.000Z`,
      });
      now += 1;
    }

    expect(repo.findByOmegaRunId("omega-transitions")?.status).toBe("succeeded");
    expect(
      repo.listEvents("omega-transitions").map((event) => event.toStatus)
    ).toEqual(["queued", "running", "waiting_approval", "running", "succeeded"]);
  });

  it("supports interrupted recovery and stale terminal states", () => {
    repo.createIfMissing({
      omegaRunId: "omega-recovery",
      status: "running",
      now: "2026-12-20T00:10:00.000Z",
    });
    repo.transition({
      omegaRunId: "omega-recovery",
      toStatus: "interrupted",
      eventType: "workflow_interrupted",
      now: "2026-12-20T00:10:01.000Z",
    });
    expect(repo.findByOmegaRunId("omega-recovery")?.status).toBe("interrupted");

    repo.transition({
      omegaRunId: "omega-recovery",
      toStatus: "running",
      eventType: "workflow_resumed",
      now: "2026-12-20T00:10:02.000Z",
    });
    repo.transition({
      omegaRunId: "omega-recovery",
      toStatus: "waiting_approval",
      eventType: "approval_requested",
      now: "2026-12-20T00:10:03.000Z",
    });
    repo.transition({
      omegaRunId: "omega-recovery",
      toStatus: "stale",
      eventType: "marked_stale",
      now: "2026-12-20T00:10:04.000Z",
    });

    expect(repo.findByOmegaRunId("omega-recovery")?.status).toBe("stale");
    expect(() =>
      repo.transition({
        omegaRunId: "omega-recovery",
        toStatus: "running",
        eventType: "workflow_resumed",
        now: "2026-12-20T00:10:05.000Z",
      })
    ).toThrow(/Invalid orchestration run transition: stale -> running/);
  });

  it("creates idempotently by omega_run_id and keeps the first record", () => {
    const first = repo.createIfMissing({
      omegaRunId: "omega-idempotent",
      workflowId: "pr-nightwatch-orchestration",
      prNumber: 7,
      status: "running",
      omegaStatus: "running",
      now: "2026-12-20T01:00:00.000Z",
      eventMessage: "first",
    });
    const second = repo.createIfMissing({
      omegaRunId: "omega-idempotent",
      status: "failed",
      omegaStatus: "failed",
      now: "2026-12-20T01:00:01.000Z",
      eventMessage: "duplicate",
    });

    expect(second.id).toBe(first.id);
    expect(second.status).toBe("running");
    expect(second.prNumber).toBe(7);
    expect(repo.listEvents("omega-idempotent")).toHaveLength(1);
    expect(repo.listEvents("omega-idempotent")[0]?.message).toBe("first");
  });

  it("records events transactionally with bounded messages and metadata", () => {
    repo.createIfMissing({
      omegaRunId: "omega-events",
      status: "running",
      now: "2026-12-20T02:00:00.000Z",
    });
    const longText = "x".repeat(5000);

    const event = repo.recordEvent({
      omegaRunId: "omega-events",
      eventType: "push_failed",
      approvalDecision: "rejected",
      currentStage: "github_push",
      eventMessage: longText,
      eventMetadata: { nodeId: "github_push", error: longText },
      now: "2026-12-20T02:00:01.000Z",
    });

    expect(event.fromStatus).toBe("running");
    expect(event.stage).toBe("github_push");
    expect(event.message).toHaveLength(2048);
    expect(event.metadata?.nodeId).toBe("github_push");
    expect(repo.findByOmegaRunId("omega-events")?.approvalDecision).toBe(
      "rejected"
    );
    expect(repo.findByOmegaRunId("omega-events")?.currentStage).toBe(
      "github_push"
    );

    const stored = db
      .prepare(
        "SELECT length(metadata_json) AS metadataLength FROM orchestration_run_events WHERE id = ?"
      )
      .get(event.id) as { metadataLength: number };
    expect(stored.metadataLength).toBeLessThanOrEqual(4096);
  });

  it("keeps metadata-only transition fields", () => {
    repo.createIfMissing({
      omegaRunId: "omega-metadata",
      status: "queued",
      now: "2026-12-20T03:00:00.000Z",
    });
    repo.transition({
      omegaRunId: "omega-metadata",
      toStatus: "failed",
      eventType: "workflow_failed",
      errorMessage: "y".repeat(10_000),
      errorCode: "resume_failed",
      completedAt: "2026-12-20T03:00:01.000Z",
      eventMessage: "failed",
      eventMetadata: { refusalCode: "policy" },
      now: "2026-12-20T03:00:01.000Z",
    });

    const run = repo.findByOmegaRunId("omega-metadata");
    expect(run?.status).toBe("failed");
    expect(run?.lastErrorMessage).toHaveLength(2048);
    expect(run?.lastErrorCode).toBe("resume_failed");
    expect(run?.completedAt).toBe("2026-12-20T03:00:01.000Z");
  });
});
