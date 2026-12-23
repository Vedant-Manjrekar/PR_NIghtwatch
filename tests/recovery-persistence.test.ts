import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/env";
import { createDatabase } from "../src/db/client";
import { SCHEMA_SQL, initializeSchema } from "../src/db/schema";
import { FakeClock, systemClock } from "../src/lib/recovery/clock";
import { createInstanceId, createProvisionalRunId, createPushIntentKey, isProvisionalRunId } from "../src/lib/recovery/ids";
import { OrchestrationRunsRepository } from "../src/db/repositories/orchestration-runs";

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

function columnNames(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

describe("recovery persistence foundations", () => {
  it("creates all recovery tables and columns on a fresh schema", () => {
    const db = freshDb();

    for (const column of [
      "instance_id",
      "owner_pid",
      "owner_started_at",
      "heartbeat_at",
      "lease_expires_at",
      "attempt",
      "idempotency_key",
      "result_omega_run_id",
      "resumed_from_run_id",
      "reconciliation_count",
    ]) {
      expect(columnNames(db, "orchestration_runs").has(column)).toBe(true);
    }
    expect(columnNames(db, "orchestration_run_events").has("dedupe_key")).toBe(true);
    expect(columnNames(db, "push_executions").has("intent_key")).toBe(true);

    for (const table of [
      "orchestration_reconciliation_leases",
      "push_intents",
    ]) {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
      ).toEqual({ name: table });
    }

    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
      (row) => row.name
    );
    expect(indexes).toContain("idx_orchestration_runs_lease");
    expect(indexes).toContain("idx_orchestration_runs_result_run");
    expect(indexes).toContain("uq_orchestration_run_events_dedupe");
    expect(indexes).toContain("uq_push_executions_intent");

    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  });

  it("migrates a Task 6.1 database additively and preserves existing rows", () => {
    // Raw database: createDatabase() would already apply the current schema.
    const db = new Database(":memory:");
    openDatabases.push(db);
    db.exec(`
      CREATE TABLE orchestration_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        omega_run_id TEXT NOT NULL UNIQUE,
        workflow_id TEXT,
        pr_number INTEGER,
        finding_index INTEGER,
        status TEXT NOT NULL,
        omega_status TEXT,
        current_stage TEXT,
        approval_id TEXT,
        approval_decision TEXT,
        run_store_path TEXT,
        last_error_code TEXT,
        last_error_message TEXT,
        started_at TEXT,
        completed_at TEXT,
        last_transition_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE orchestration_run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        omega_run_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        stage TEXT,
        message TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE push_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_number INTEGER NOT NULL,
        workspace_id TEXT NOT NULL,
        omega_run_id TEXT,
        approval_record_id INTEGER,
        head_branch TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        original_head_sha TEXT NOT NULL,
        pushed_commit_sha TEXT,
        status TEXT NOT NULL,
        autonomous INTEGER NOT NULL DEFAULT 0,
        commit_message TEXT,
        modified_files_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO orchestration_runs
        (omega_run_id, status, last_transition_at, created_at, updated_at)
        VALUES ('omega-legacy', 'running', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z');
      INSERT INTO orchestration_run_events
        (omega_run_id, event_type, created_at)
        VALUES ('omega-legacy', 'workflow_started', '2026-12-19T00:00:00.000Z');
    `);

    initializeSchema(db);
    initializeSchema(db); // repeated initialization is safe

    const run = db.prepare("SELECT * FROM orchestration_runs WHERE omega_run_id = ?").get("omega-legacy") as Record<string, unknown>;
    expect(run.status).toBe("running");
    expect(run.attempt).toBe(0);
    expect(run.reconciliation_count).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM orchestration_run_events").get()).toEqual({ count: 1 });
    expect(columnNames(db, "orchestration_runs").has("lease_expires_at")).toBe(true);
  });

  it("fresh schema SQL is idempotent with initializeSchema", () => {
    const db = freshDb();
    db.exec(SCHEMA_SQL);
    expect(() => initializeSchema(db)).not.toThrow();
    expect(() => initializeSchema(db)).not.toThrow();
  });

  it("exposes safe recovery defaults and keeps autonomous push disabled", () => {
    const config = loadConfig({});
    expect(config.allowAutonomousPush).toBe(false);
    expect(config.recoveryHeartbeatMs).toBe(10_000);
    expect(config.recoveryLeaseMs).toBe(60_000);
    expect(config.reconciliationLeaseMs).toBe(120_000);
    expect(config.reconcileOnStartup).toBe(true);
    expect(config.reconciliationMissingRunPolicy).toBe("interrupted");
  });

  it("rekeys a provisional index onto the original Omega run id without losing events", () => {
    const db = freshDb();
    const repo = new OrchestrationRunsRepository(db);
    const provisional = createProvisionalRunId("instance-a");

    repo.createIfMissing({
      omegaRunId: provisional,
      status: "queued",
      now: "2026-12-20T01:00:00.000Z",
      instanceId: "instance-a",
      eventType: "workflow_started",
    });
    repo.transitionIf({
      omegaRunId: provisional,
      expectedStatus: "queued",
      toStatus: "running",
      eventType: "workflow_started",
      now: "2026-12-20T01:00:00.000Z",
      instanceId: "instance-a",
      leaseExpiresAt: "2026-12-20T01:01:00.000Z",
    });

    const rekeyed = repo.rekeyProvisionalRunId(provisional, "omega-real", {
      now: "2026-12-20T01:00:01.000Z",
    });

    expect(rekeyed.omegaRunId).toBe("omega-real");
    expect(repo.findByOmegaRunId(provisional)).toBeNull();
    expect(repo.findByOmegaRunId("omega-real")?.status).toBe("running");
    expect(repo.listEvents("omega-real")).toHaveLength(2);
    expect(repo.listEvents(provisional)).toHaveLength(0);
  });

  it("provides injectable clocks and unique ownership identifiers", () => {
    const clock = new FakeClock("2026-12-20T01:00:00.000Z");
    expect(clock.now()).toBe("2026-12-20T01:00:00.000Z");
    clock.advance(1500);
    expect(clock.now()).toBe("2026-12-20T01:00:01.500Z");
    expect(systemClock.nowMs()).toBeGreaterThan(0);

    const a = createInstanceId();
    const b = createInstanceId();
    expect(a).not.toBe(b);
    const provisional = createProvisionalRunId(a);
    expect(isProvisionalRunId(provisional)).toBe(true);
    expect(isProvisionalRunId("omega-real")).toBe(false);

    const keyInput = {
      omegaRunId: "omega-1",
      approvalId: "github-push-approval",
      prNumber: 7,
      workspaceId: "ws-1",
      originalHeadSha: "sha-1",
    };
    expect(createPushIntentKey(keyInput)).toBe(createPushIntentKey(keyInput));
    expect(createPushIntentKey({ ...keyInput, originalHeadSha: "sha-2" })).not.toBe(
      createPushIntentKey(keyInput)
    );
  });
});
