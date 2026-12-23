import type { FetchFn } from "@/services/github-client";
import { GitHubApiError } from "@/lib/errors";
import type { RunnerLogger } from "@/lib/runner/structured-logger";
import type { RateLimitSnapshot } from "@/lib/runner/types";

export interface GitHubRateLimiterOptions {
  nowMs?: () => number;
}

function parseRetryAfterMs(
  value: string | null,
  nowMs: number
): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

function headerValue(
  headers: Headers | { get(name: string): string | null },
  name: string
): string | null {
  return headers.get(name);
}

/**
 * Tracks GitHub rate-limit state observed from response headers. Pure
 * state machine; the guarded fetch below consumes it to decide waits.
 */
export class GitHubRateLimiter {
  private limit: number | null = null;
  private remaining: number | null = null;
  private resetAt: string | null = null;
  private blockedUntilMs: number | null = null;
  private throttledResponses = 0;
  private retryAfterSeen = 0;
  private lastObservedAt: string | null = null;
  private lastResponseRateLimited = false;
  private readonly nowMs: () => number;

  constructor(options: GitHubRateLimiterOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Observes one GitHub response. `status` may be 0 for network errors. */
  note(
    headers: Headers | { get(name: string): string | null },
    status: number,
    nowIso?: string
  ): void {
    const limitHeader = headerValue(headers, "x-ratelimit-limit");
    const remainingHeader = headerValue(headers, "x-ratelimit-remaining");
    const resetHeader = headerValue(headers, "x-ratelimit-reset");
    const retryAfter = headerValue(headers, "retry-after");

    if (limitHeader !== null && Number.isFinite(Number(limitHeader))) {
      this.limit = Number(limitHeader);
    }
    if (remainingHeader !== null && Number.isFinite(Number(remainingHeader))) {
      this.remaining = Number(remainingHeader);
    }
    if (resetHeader !== null && Number.isFinite(Number(resetHeader))) {
      this.resetAt = new Date(Number(resetHeader) * 1000).toISOString();
    }
    this.lastObservedAt =
      nowIso ?? new Date(this.nowMs()).toISOString();

    const remainingExhausted =
      remainingHeader !== null && Number(remainingHeader) === 0;
    const isRateLimited = status === 429 || (status === 403 && remainingExhausted);
    this.lastResponseRateLimited = isRateLimited;
    if (isRateLimited) {
      this.throttledResponses += 1;
    }
    if (retryAfter !== null && retryAfter.trim().length > 0) {
      this.retryAfterSeen += 1;
    }
    if (!isRateLimited) {
      return;
    }

    const nowMs = this.nowMs();
    let candidateMs: number | null = null;
    const retryAfterMs = parseRetryAfterMs(retryAfter, nowMs);
    if (retryAfterMs !== null) {
      candidateMs = nowMs + retryAfterMs;
    }
    if (resetHeader !== null && Number.isFinite(Number(resetHeader))) {
      const resetMs = Number(resetHeader) * 1000;
      candidateMs = Math.max(candidateMs ?? 0, resetMs);
    }
    if (candidateMs !== null && candidateMs > (this.blockedUntilMs ?? 0)) {
      this.blockedUntilMs = candidateMs;
    }
  }

  isBlocked(nowMs = this.nowMs()): boolean {
    return this.blockedUntilMs !== null && this.blockedUntilMs > nowMs;
  }

  /** Milliseconds until the rate-limit block clears (0 when not blocked). */
  blockWaitMs(nowMs = this.nowMs()): number {
    if (this.blockedUntilMs === null) {
      return 0;
    }
    return Math.max(0, this.blockedUntilMs - nowMs);
  }

  /** True when the most recent noted response was rate-limited (429 / 403+0). */
  lastResponseWasRateLimited(): boolean {
    return this.lastResponseRateLimited;
  }

  snapshot(): RateLimitSnapshot {
    const nowMs = this.nowMs();
    return {
      limit: this.limit,
      remaining: this.remaining,
      resetAt: this.resetAt,
      blockedUntil:
        this.blockedUntilMs !== null
          ? new Date(this.blockedUntilMs).toISOString()
          : null,
      blocked: this.isBlocked(nowMs),
      throttledResponses: this.throttledResponses,
      retryAfterSeen: this.retryAfterSeen,
      lastObservedAt: this.lastObservedAt,
    };
  }
}

export interface GuardedFetchOptions {
  fetchImpl: FetchFn;
  limiter: GitHubRateLimiter;
  maxRetries: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Upper bound on a single rate-limit reset wait; beyond this we fail closed. */
  maxRateWaitMs: number;
  sleep: (ms: number) => Promise<void>;
  nowMs?: () => number;
  random?: () => number;
  logger?: RunnerLogger;
  onRetry?: (info: {
    attempt: number;
    waitMs: number;
    reason: string;
    url: string;
  }) => void;
}

export interface GuardedFetchStats {
  requests: number;
  retries: number;
  rateLimitWaits: number;
  rateLimitWaitMs: number;
  errors: number;
}

export interface GuardedFetch {
  fetch: FetchFn;
  limiter: GitHubRateLimiter;
  stats: () => GuardedFetchStats;
}

export function isRetryableStatus(status: number): boolean {
  if (status === 429) {
    return true;
  }
  return status >= 500 && status <= 599;
}

/**
 * Wraps fetch with GitHub rate-limit awareness:
 * - honours Retry-After / x-ratelimit-reset before each attempt (bounded by
 *   maxRateWaitMs — beyond that the request fails closed);
 * - retries 429 / rate-limited 403 / 5xx / network errors with bounded
 *   exponential backoff plus jitter;
 * - never retries auth (401) or missing (404) responses.
 */
export function createGuardedFetch(options: GuardedFetchOptions): GuardedFetch {
  const {
    fetchImpl,
    limiter,
    maxRetries,
    backoffBaseMs,
    backoffMaxMs,
    maxRateWaitMs,
    sleep,
  } = options;
  const nowMs = options.nowMs ?? (() => Date.now());
  const random = options.random ?? (() => Math.random());
  const stats: GuardedFetchStats = {
    requests: 0,
    retries: 0,
    rateLimitWaits: 0,
    rateLimitWaitMs: 0,
    errors: 0,
  };

  const guardedFetch: FetchFn = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    stats.requests += 1;
    let attempt = 0;
    let lastError: unknown = null;

    for (;;) {
      const gateWaitMs = limiter.blockWaitMs(nowMs());
      if (gateWaitMs > 0) {
        if (gateWaitMs > maxRateWaitMs) {
          stats.errors += 1;
          throw new GitHubApiError(
            `GitHub rate-limit block (${gateWaitMs}ms) exceeds bounded wait budget ${maxRateWaitMs}ms; failing closed`,
            429,
            "GITHUB_RATE_LIMIT_WAIT_EXCEEDED"
          );
        }
        stats.rateLimitWaits += 1;
        stats.rateLimitWaitMs += gateWaitMs;
        await sleep(gateWaitMs);
      }

      let response: Response;
      try {
        response = await fetchImpl(url, init);
      } catch (error) {
        // Network errors and client-side aborts/timeouts are retryable.
        lastError = error;
        if (attempt >= maxRetries) {
          stats.errors += 1;
          const message =
            error instanceof Error ? error.message : "Network error";
          throw new GitHubApiError(
            `GitHub API network error after ${attempt + 1} attempt(s): ${message}`,
            502,
            "GITHUB_NETWORK_ERROR"
          );
        }
        const waitMs2 = computeBackoffMs(attempt, backoffBaseMs, backoffMaxMs, random());
        attempt += 1;
        stats.retries += 1;
        options.onRetry?.({
          attempt,
          waitMs: waitMs2,
          reason: "network_error",
          url,
        });
        await sleep(waitMs2);
        continue;
      }

      limiter.note(response.headers, response.status);

      if (response.ok) {
        return response;
      }

      const rateLimited = limiter.lastResponseWasRateLimited();
      const retryable =
        rateLimited ||
        isRetryableStatus(response.status) ||
        (response.status === 403 && limiter.isBlocked());

      if (!retryable || attempt >= maxRetries) {
        return response;
      }

      let waitMs: number;
      let reason: string;
      if (rateLimited) {
        const blockWait = limiter.blockWaitMs(nowMs());
        if (blockWait > maxRateWaitMs) {
          stats.errors += 1;
          throw new GitHubApiError(
            `GitHub rate-limit block (${blockWait}ms) exceeds bounded wait budget ${maxRateWaitMs}ms; failing closed`,
            429,
            "GITHUB_RATE_LIMIT_WAIT_EXCEEDED"
          );
        }
        if (blockWait > 0) {
          stats.rateLimitWaits += 1;
          stats.rateLimitWaitMs += blockWait;
          await sleep(blockWait);
          attempt += 1;
          stats.retries += 1;
          reason = "rate_limit_retry_after";
          options.onRetry?.({ attempt, waitMs: blockWait, reason, url });
          continue;
        }
        waitMs = computeBackoffMs(attempt, backoffBaseMs, backoffMaxMs, random());
        reason = "rate_limit";
      } else {
        waitMs = computeBackoffMs(attempt, backoffBaseMs, backoffMaxMs, random());
        reason = `http_${response.status}`;
      }

      attempt += 1;
      stats.retries += 1;
      options.onRetry?.({ attempt, waitMs, reason, url });
      await sleep(waitMs);
    }
  };

  return {
    fetch: guardedFetch,
    limiter,
    stats: () => ({ ...stats }),
  };
}

/** Exponential backoff with jitter, capped at maxMs. */
export function computeBackoffMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  jitter: number
): number {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  const clampedJitter = Math.min(1, Math.max(0, jitter));
  return Math.round(exponential + clampedJitter * baseMs);
}