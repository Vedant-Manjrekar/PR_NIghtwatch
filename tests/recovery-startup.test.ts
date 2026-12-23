import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reconcileMock, getDbMock, remoteReaderFactoryMock } = vi.hoisted(() => ({
  reconcileMock: vi.fn(),
  getDbMock: vi.fn(),
  remoteReaderFactoryMock: vi.fn(),
}));

vi.mock("../src/lib/recovery/reconciliation", () => ({
  reconcileOrchestrationRuns: reconcileMock,
}));
vi.mock("@/db/client", () => ({ getDb: getDbMock }));
vi.mock("../src/lib/recovery/remote-head", () => ({
  createRemoteHeadReader: remoteReaderFactoryMock,
}));

import { loadConfig } from "../src/config/env";
import {
  register,
  resetStartupReconciliationForTests,
  runStartupReconciliation,
} from "../src/instrumentation";

const report = {
  mode: "write" as const,
  startedAt: "2026-12-20T20:00:00.000Z",
  finishedAt: "2026-12-20T20:00:00.000Z",
  ownerId: "startup",
  leaseAcquired: true,
  leaseExpiresAt: null,
  omegaRecords: 0,
  findings: [],
  errors: [],
  counts: {
    leave_running: 0,
    leave_waiting: 0,
    leave_terminal: 0,
    leave_interrupted: 0,
    finalize: 0,
    mark_interrupted: 0,
    mark_stale: 0,
    backfill: 0,
    resolve_push_intent: 0,
    lineage_only: 0,
  },
};

let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  originalEnv = { ...process.env };
  process.env.DATABASE_PATH = ":memory:";
  process.env.OMEGA_RUN_STORE_PATH = "/unused/workflow-runs.json";
  delete process.env.RECONCILIATION_ON_STARTUP;
  reconcileMock.mockResolvedValue(report);
  getDbMock.mockReturnValue({ mock: "db" });
  remoteReaderFactoryMock.mockReturnValue(vi.fn());
  resetStartupReconciliationForTests();
});

afterEach(() => {
  process.env = originalEnv;
  resetStartupReconciliationForTests();
});

describe("startup reconciliation integration", () => {
  it("starts once, nonblockingly, in write mode only", async () => {
    expect(register()).toBeUndefined();
    expect(register()).toBeUndefined();
    await Promise.resolve();

    expect(reconcileMock).toHaveBeenCalledTimes(1);
    expect(reconcileMock.mock.calls[0][0]).toMatchObject({ mode: "write" });
    expect(getDbMock).toHaveBeenCalledTimes(1);
  });

  it("honors RECONCILIATION_ON_STARTUP=false and never retries automatically", () => {
    process.env.RECONCILIATION_ON_STARTUP = "false";

    register();
    register();

    expect(reconcileMock).not.toHaveBeenCalled();
  });

  it("logs a startup failure without throwing or scheduling a retry", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    reconcileMock.mockRejectedValue(new Error("database unavailable"));

    expect(() => register()).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();

    expect(errorSpy).toHaveBeenCalledWith(
      "[recovery] startup reconciliation failed: database unavailable"
    );
    expect(reconcileMock).toHaveBeenCalledTimes(1);
  });

  it("allows an explicit forced run to bypass the startup flag", async () => {
    const config = { ...loadConfig({}), reconcileOnStartup: false };
    const db = { mock: "forced-db" };

    const result = await runStartupReconciliation({
      config,
      db: db as never,
      force: true,
    });

    expect(result).toBe(report);
    expect(reconcileMock).toHaveBeenCalledTimes(1);
    expect(reconcileMock.mock.calls[0][0]).toMatchObject({ db, mode: "write" });
  });
});
