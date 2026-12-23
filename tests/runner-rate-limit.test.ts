import { describe, expect, it, vi } from "vitest";
import { GitHubApiError } from "../src/lib/errors";
import {
  computeBackoffMs,
  createGuardedFetch,
  GitHubRateLimiter,
} from "../src/lib/runner/rate-limit";

function headers(record: Record<string, string>): Headers {
  return new Headers(record);
}

function response(status: number, record: Record<string, string> = {}): Response {
  return new Response("{}", { status, headers: record });
}

function makeGuard(
  fetchImpl: typeof fetch,
  options: {
    maxRetries?: number;
    backoffBaseMs?: number;
    backoffMaxMs?: number;
    maxRateWaitMs?: number;
    nowStartMs?: number;
    random?: () => number;
  } = {}
) {
  const sleeps: number[] = [];
  let nowMs = options.nowStartMs ?? 1_000_000;
  const limiter = new GitHubRateLimiter({ nowMs: () => nowMs });
  const guarded = createGuardedFetch({
    fetchImpl,
    limiter,
    maxRetries: options.maxRetries ?? 3,
    backoffBaseMs: options.backoffBaseMs ?? 1_000,
    backoffMaxMs: options.backoffMaxMs ?? 30_000,
    maxRateWaitMs: options.maxRateWaitMs ?? 120_000,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    nowMs: () => nowMs,
    random: options.random ?? (() => 0),
  });
  return { ...guarded, sleeps, advance: (ms: number) => (nowMs += ms) };
}

describe("GitHubRateLimiter", () => {
  it("tracks limit headers and blocks until reset on 403 with zero remaining", () => {
    const limiter = new GitHubRateLimiter({ nowMs: () => 5_000 });
    limiter.note(
      headers({
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "65", // epoch seconds → 65_000 ms
      }),
      403
    );

    expect(limiter.isBlocked(5_000)).toBe(true);
    expect(limiter.blockWaitMs(5_000)).toBe(60_000);
    expect(limiter.snapshot().limit).toBe(5000);
    expect(limiter.snapshot().remaining).toBe(0);
    expect(limiter.snapshot().throttledResponses).toBe(1);
    expect(limiter.lastResponseWasRateLimited()).toBe(true);
  });

  it("parses Retry-After in seconds and HTTP-date form", () => {
    const limiter = new GitHubRateLimiter({ nowMs: () => 10_000 });
    limiter.note(headers({ "retry-after": "90" }), 429);
    expect(limiter.blockWaitMs(10_000)).toBe(90_000);
    expect(limiter.snapshot().retryAfterSeen).toBe(1);

    const second = new GitHubRateLimiter({ nowMs: () => 10_000 });
    second.note(
      headers({ "retry-after": new Date(70_000).toUTCString() }),
      429
    );
    expect(second.blockWaitMs(10_000)).toBe(60_000);
  });

  it("does not block on ordinary 403s with remaining budget", () => {
    const limiter = new GitHubRateLimiter({ nowMs: () => 0 });
    limiter.note(headers({ "x-ratelimit-remaining": "4999" }), 403);
    expect(limiter.isBlocked(0)).toBe(false);
    expect(limiter.lastResponseWasRateLimited()).toBe(false);
  });
});

describe("createGuardedFetch", () => {
  it("waits for Retry-After then retries a 429 successfully", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        response(429, { "retry-after": "2", "x-ratelimit-remaining": "0" })
      )
      .mockResolvedValueOnce(response(200));

    const guard = makeGuard(fetchMock);
    const result = await guard.fetch("https://api.github.com/rate", { method: "GET" });

    expect(result.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(guard.sleeps).toEqual([2000]);
    expect(guard.stats().rateLimitWaits).toBe(1);
    expect(guard.stats().rateLimitWaitMs).toBe(2000);
  });

  it("waits until x-ratelimit-reset on a rate-limited 403", async () => {
    const nowStart = 60_000; // 60s into the epoch
    const resetEpoch = 65; // 65s epoch → 5s wait
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        response(403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetEpoch),
        })
      )
      .mockResolvedValueOnce(response(200));

    const guard = makeGuard(fetchMock, { nowStartMs: nowStart });
    const result = await guard.fetch("https://api.github.com/x");

    expect(result.status).toBe(200);
    expect(guard.sleeps).toEqual([5000]);
  });

  it("fails closed when the rate-limit wait exceeds the bounded budget", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        response(429, { "retry-after": "3600" })
      );
    const guard = makeGuard(fetchMock, { maxRateWaitMs: 120_000 });

    await expect(guard.fetch("https://api.github.com/y")).rejects.toBeInstanceOf(
      GitHubApiError
    );
    await expect(guard.fetch("https://api.github.com/y")).rejects.toMatchObject({
      code: "GITHUB_RATE_LIMIT_WAIT_EXCEEDED",
    });
  });

  it("retries 5xx with bounded exponential backoff and jitter", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(503));
    const guard = makeGuard(fetchMock, {
      backoffBaseMs: 1_000,
      backoffMaxMs: 30_000,
      maxRetries: 3,
      random: () => 0.5,
    });

    const result = await guard.fetch("https://api.github.com/z");

    expect(result.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(4); // initial + 3 retries
    // base*2^attempt + jitter(0.5 * base): 1500, 2500, 4500
    expect(guard.sleeps).toEqual([1500, 2500, 4500]);
    expect(guard.stats().retries).toBe(3);
  });

  it("caps backoff at backoffMaxMs", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(500));
    const guard = makeGuard(fetchMock, {
      backoffBaseMs: 1_000,
      backoffMaxMs: 2_500,
      maxRetries: 5,
    });

    await guard.fetch("https://api.github.com/cap");
    expect(guard.sleeps).toEqual([1000, 2000, 2500, 2500, 2500]);
  });

  it("does not retry 404 or 401", async () => {
    const notFound = vi.fn<typeof fetch>().mockResolvedValue(response(404));
    const guard404 = makeGuard(notFound);
    const r1 = await guard404.fetch("https://api.github.com/missing");
    expect(r1.status).toBe(404);
    expect(notFound).toHaveBeenCalledTimes(1);
    expect(guard404.sleeps).toEqual([]);

    const unauthorized = vi.fn<typeof fetch>().mockResolvedValue(response(401));
    const guard401 = makeGuard(unauthorized);
    const r2 = await guard401.fetch("https://api.github.com/auth");
    expect(r2.status).toBe(401);
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it("retries network errors and throws GitHubApiError after the cap", async () => {
    const failing = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("socket hang up"));
    const guard = makeGuard(failing, { maxRetries: 2 });

    await expect(guard.fetch("https://api.github.com/net")).rejects.toMatchObject({
      code: "GITHUB_NETWORK_ERROR",
    });
    expect(failing).toHaveBeenCalledTimes(3); // initial + 2 retries
    expect(guard.sleeps).toEqual([1000, 2000]);
  });

  it("passes through successful responses without waiting", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(200));
    const guard = makeGuard(fetchMock);
    const result = await guard.fetch("https://api.github.com/ok");
    expect(result.status).toBe(200);
    expect(guard.sleeps).toEqual([]);
    expect(guard.stats().requests).toBe(1);
  });

  it("computes backoff with capped exponential growth", () => {
    expect(computeBackoffMs(0, 1000, 30_000, 0)).toBe(1000);
    expect(computeBackoffMs(1, 1000, 30_000, 0)).toBe(2000);
    expect(computeBackoffMs(2, 1000, 30_000, 0)).toBe(4000);
    expect(computeBackoffMs(10, 1000, 30_000, 0)).toBe(30_000);
    expect(computeBackoffMs(0, 1000, 30_000, 1)).toBe(2000);
  });
});