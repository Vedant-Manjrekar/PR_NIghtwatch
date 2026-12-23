import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "../src/db/client";
import { OrchestrationRunsRepository } from "../src/db/repositories/orchestration-runs";
import { FakeClock } from "../src/lib/recovery/clock";
import { ExecutionLeaseController } from "../src/lib/recovery/execution-lease";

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

describe("execution lease controller", () => {
  it("renews only while the exact owner still holds an unexpired lease", () => {
    const db = freshDb();
    const repo = new OrchestrationRunsRepository(db);
    const clock = new FakeClock("2026-12-20T19:00:00.000Z");
    repo.createIfMissing({
      omegaRunId: "omega-heartbeat",
      status: "running",
      now: clock.now(),
      instanceId: "instance-a",
      leaseExpiresAt: "2026-12-20T19:01:00.000Z",
    });
    const controller = new ExecutionLeaseController({
      repo,
      instanceId: "instance-a",
      clock,
      heartbeatMs: 10_000,
      leaseMs: 60_000,
      scheduleHeartbeat: false,
    });

    controller.start("omega-heartbeat");
    expect(repo.findByOmegaRunId("omega-heartbeat")?.heartbeatAt).toBe(clock.now());
    expect(repo.findByOmegaRunId("omega-heartbeat")?.leaseExpiresAt).toBe(
      "2026-12-20T19:01:00.000Z"
    );

    clock.advance(5_000);
    expect(controller.tick()).toBe(true);
    expect(repo.findByOmegaRunId("omega-heartbeat")?.leaseExpiresAt).toBe(
      "2026-12-20T19:01:05.000Z"
    );
    expect(controller.ownershipLost).toBe(false);

    controller.stop();
    expect(controller.tick()).toBe(false);
    expect(controller.ownershipLost).toBe(false);
  });

  it("stops permanently when the lease expired or ownership was superseded", () => {
    const db = freshDb();
    const repo = new OrchestrationRunsRepository(db);
    const clock = new FakeClock("2026-12-20T19:00:00.000Z");
    repo.createIfMissing({
      omegaRunId: "omega-expired-owner",
      status: "running",
      now: "2026-12-20T18:58:00.000Z",
      instanceId: "old-instance",
      leaseExpiresAt: "2026-12-20T18:59:00.000Z",
    });
    const controller = new ExecutionLeaseController({
      repo,
      instanceId: "old-instance",
      clock,
      heartbeatMs: 10_000,
      leaseMs: 60_000,
      scheduleHeartbeat: false,
    });

    controller.start("omega-expired-owner");

    expect(controller.ownershipLost).toBe(true);
    expect(repo.findByOmegaRunId("omega-expired-owner")?.leaseExpiresAt).toBe(
      "2026-12-20T18:59:00.000Z"
    );
    clock.advance(20_000);
    expect(controller.tick()).toBe(false);
  });
});
