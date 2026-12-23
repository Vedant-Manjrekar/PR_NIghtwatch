import type Database from "better-sqlite3";
import type { Clock } from "@/lib/recovery/clock";

/** The only job type the supervised runner enqueues today. */
export const RUNNER_JOB_TYPE = "pr_fix_workflow";

export type RunnerJobStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "exhausted"
  | "cancelled";

export type RunnerJobOutcome =
  | "completed"
  | "stopped_at_approval"
  | "attempt_cap"
  | "budget_exceeded"
  | "superseded_by_new_head"
  | "error";

export interface RunnerJob {
  id: number;
  jobKey: string;
  jobType: string;
  prNumber: number;
  headSha: string;
  status: RunnerJobStatus;
  outcome: string | null;
  attempts: number;
  maxAttempts: number;
  availableAt: string;
  lastError: string | null;
  omegaRunId: string | null;
  workspaceId: string | null;
  claimedBy: string | null;
  claimedAt: string | null;
  leaseExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface EligiblePr {
  prNumber: number;
  headSha: string;
}

export type CircuitBreakerState = "closed" | "open" | "half_open";

export interface RateLimitSnapshot {
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
  blockedUntil: string | null;
  blocked: boolean;
  throttledResponses: number;
  retryAfterSeen: number;
  lastObservedAt: string | null;
}

export interface WorkerState {
  workerId: number;
  state: "idle" | "running";
  currentJob: {
    id: number;
    prNumber: number;
    headSha: string;
    startedAt: string;
  } | null;
}

export interface DiskGuardSnapshot {
  ok: boolean;
  checkedAt: string | null;
  freeBytes: number | null;
  minFreeBytes: number;
  walBytes: number | null;
  walMaxBytes: number;
  walCheckpointAttempted: boolean;
  reasons: string[];
}

export interface LastCycleSummary {
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  synced: boolean;
  enqueued: number;
  skippedExisting: number;
  errors: string[];
  blockedReason: string | null;
}

export interface RunnerHealthSnapshot {
  status: "starting" | "running" | "draining" | "stopped" | "error";
  instanceId: string;
  startedAt: string | null;
  uptimeMs: number | null;
  lastPollAt: string | null;
  nextPollAt: string | null;
  pollCount: number;
  consecutiveCycleFailures: number;
  circuitBreaker: {
    state: CircuitBreakerState;
    openedAt: string | null;
    cooldownUntil: string | null;
  };
  queue: {
    pending: number;
    running: number;
    succeeded: number;
    failed: number;
    exhausted: number;
    cancelled: number;
  };
  workers: WorkerState[];
  lastError: {
    message: string;
    at: string;
    phase: string;
  } | null;
  rateLimit: RateLimitSnapshot;
  diskGuard: DiskGuardSnapshot;
  lastCycle: LastCycleSummary | null;
}

export interface CycleSummary {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  synced: boolean;
  enqueued: number;
  skippedExisting: number;
  errors: string[];
  blockedReason: string | null;
}

/**
 * Injectable workflow trigger. Production wiring passes
 * `runPrNightwatchWorkflow` from omega/run.ts. The supervised runner must
 * never invoke the resume/approval path; it may only start new runs and stop
 * when the workflow reaches the mandatory human approval gate.
 */
export type WorkflowRunnerFn = (options: {
  prNumber: number;
  findingIndex: number;
  db: Database.Database;
  clock: Clock;
  instanceId: string;
}) => Promise<{
  runId: string;
  status: string;
  steps?: ReadonlyArray<{
    nodeId: string;
    status: string;
    output?: unknown;
  }>;
}>;

