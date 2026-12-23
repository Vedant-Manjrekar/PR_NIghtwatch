import { describe, expect, it } from "vitest";
import { buildHarness, seedFailingPr, waitForReal } from "./runner-test-utils";
import { FakeClock } from "../src/lib/recovery/clock";
// (health server + rate limiter wired through a dedicated runner instance)
import { GitHubRateLimiter } from "../src/lib/runner/rate-limit";
import { RunnerHealthServer } from "../src/lib/runner/health-server";
import { RunnerLogger } from "../src/lib/runner/structured-logger";
import { SupervisedRunner } from "../src/lib/runner/runner";
import type { RunnerHealthSnapshot } from "../src/lib/runner/types";

describe("runner health endpoint", () => {
  it("serves uptime, poll timing, queue depth, workers, errors, and rate-limit state", async () => {
    const clock = new FakeClock("2026-12-20T00:00:00.000Z");
    const rateLimiter = new GitHubRateLimiter({ nowMs: () => clock.nowMs() });
    const healthServer: RunnerHealthServer = new RunnerHealthServer({
      host: "127.0.0.1",
      port: 0,
      getSnapshot: (): RunnerHealthSnapshot => runner.healthSnapshot(),
    });

    const harness = buildHarness({
      clock,
      config: { runnerPollIntervalMs: 120_000 },
    });
    // Rebuild the runner with the health server + rate limiter wired in.
    const db = harness.db;
    const runner = new SupervisedRunner({
      db,
      config: {
        ...harness.config,
        runnerPollIntervalMs: 120_000,
      },
      clock,
      logger: new RunnerLogger({}),
      instanceId: "health-test-instance",
      sync: async () => undefined,
      workflowRunner: async () => ({ runId: "run-h", status: "waiting", steps: [] }),
      healthServer,
      rateLimiter,
      registerSignals: false,
    });

    try {
      seedFailingPr(db, 100, "sha-100");
      // Observe a rate-limited response so the snapshot carries rate-limit state.
      rateLimiter.note(
        new Headers({
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "0",
          "retry-after": "30",
        }),
        429
      );

      await runner.start();
      await waitForReal(
        () => runner.healthSnapshot().pollCount >= 1,
        3_000
      );

      const port = healthServer.port();
      expect(port).toBeGreaterThan(0);

      const response = await fetch(`http://127.0.0.1:${port}/health`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.status).toBe("running");
      expect(body.instanceId).toBe("health-test-instance");
      expect(body.uptimeMs).toBeTypeOf("number");
      expect(body.lastPollAt).toBeTypeOf("string");
      expect(body.nextPollAt).toBeTypeOf("string");
      expect(body.pollCount).toBeTypeOf("number");
      const queue = body.queue as Record<string, number>;
      expect(queue).toHaveProperty("pending");
      expect(queue).toHaveProperty("running");
      expect(queue).toHaveProperty("succeeded");
      expect(queue).toHaveProperty("exhausted");
      expect(Array.isArray(body.workers)).toBe(true);
      const rateLimit = body.rateLimit as Record<string, unknown>;
      expect(rateLimit.throttledResponses).toBe(1);
      expect(rateLimit.blocked).toBe(true);
      const diskGuard = body.diskGuard as Record<string, unknown>;
      expect(diskGuard).toHaveProperty("minFreeBytes");
      expect(body.circuitBreaker).toMatchObject({ state: "closed" });
      expect(body).toHaveProperty("lastCycle");

      const live = await fetch(`http://127.0.0.1:${port}/health/live`);
      expect(live.status).toBe(200);
      expect(await live.json()).toEqual({ status: "ok" });

      const notFound = await fetch(`http://127.0.0.1:${port}/nope`);
      expect(notFound.status).toBe(404);

      await runner.stop("health_test_done");
      // Server must be closed after stop.
      await expect(
        fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })
      ).rejects.toThrow();
    } finally {
      await healthServer.stop().catch(() => undefined);
      harness.cleanup();
    }
  });

  it("reports circuit breaker state after repeated cycle failures", async () => {
    const harness = buildHarness({
      config: {
        runnerCycleFailureThreshold: 2,
        runnerCircuitCooldownMs: 600_000,
      },
      sync: async () => {
        throw new Error("github unreachable");
      },
    });
    try {
      await harness.runner.runCycle();
      await harness.runner.runCycle();
      const snapshot = harness.runner.healthSnapshot();
      expect(snapshot.consecutiveCycleFailures).toBe(2);
      expect(snapshot.circuitBreaker.state).toBe("open");
      expect(snapshot.circuitBreaker.cooldownUntil).not.toBeNull();
      expect(snapshot.lastError?.message).toContain("github unreachable");

      // While the breaker is open, cycles are skipped without hitting sync.
      const syncCallsBefore = harness.syncCalls;
      const summary = await harness.runner.runCycle();
      expect(summary.blockedReason).toBe("circuit_open");
      expect(harness.syncCalls).toBe(syncCallsBefore);

      // After the cooldown elapses, one probe cycle runs (half-open).
      harness.clock.advance(600_000 + 1_000);
      await harness.runner.runCycle();
      const after = harness.runner.healthSnapshot();
      expect(after.circuitBreaker.state).toBe("open"); // probe failed again
      expect(after.consecutiveCycleFailures).toBe(3);
    } finally {
      harness.cleanup();
    }
  });
});