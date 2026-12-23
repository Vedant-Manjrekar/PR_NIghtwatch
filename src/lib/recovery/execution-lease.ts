import { OrchestrationRunsRepository } from "@/db/repositories/orchestration-runs";
import type { Clock } from "./clock";
import { systemClock } from "./clock";

export interface ExecutionLeaseOptions {
  repo: OrchestrationRunsRepository | null;
  instanceId: string;
  clock?: Clock;
  heartbeatMs: number;
  leaseMs: number;
  /** Set false in tests to drive ticks explicitly. */
  scheduleHeartbeat?: boolean;
  onError?: (error: unknown) => void;
}

/**
 * Renews only the run this process owns. A missed renewal (loss of ownership,
 * terminal state, or DB failure) stops the heartbeat permanently.
 */
export class ExecutionLeaseController {
  private readonly clock: Clock;
  private readonly scheduleHeartbeat: boolean;
  private timer: ReturnType<typeof setInterval> | null = null;
  private runId: string | null = null;
  private stopped = false;
  private lostOwnership = false;

  constructor(private readonly options: ExecutionLeaseOptions) {
    this.clock = options.clock ?? systemClock;
    this.scheduleHeartbeat = options.scheduleHeartbeat !== false;
  }

  start(runId: string): void {
    this.runId = runId;
    this.stopped = false;
    this.lostOwnership = false;
    this.tick();
    if (this.stopped || !this.scheduleHeartbeat || this.timer) {
      return;
    }
    this.timer = setInterval(() => this.tick(), this.options.heartbeatMs);
    this.timer.unref?.();
  }

  tick(now = this.clock.now()): boolean {
    if (this.stopped || !this.runId || !this.options.repo) {
      return false;
    }
    try {
      const renewed = this.options.repo.renewExecutionLease({
        omegaRunId: this.runId,
        instanceId: this.options.instanceId,
        now,
        leaseExpiresAt: new Date(Date.parse(now) + this.options.leaseMs).toISOString(),
      });
      if (!renewed) {
        this.lostOwnership = true;
        this.stop();
      }
      return renewed;
    } catch (error) {
      this.stop();
      this.options.onError?.(error);
      return false;
    }
  }

  get ownershipLost(): boolean {
    return this.lostOwnership;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export function executionOwnershipAt(
  now: string,
  instanceId: string,
  leaseMs: number
): {
  instanceId: string;
  ownerPid: number;
  ownerStartedAt: string;
  heartbeatAt: string;
  leaseExpiresAt: string;
} {
  return {
    instanceId,
    ownerPid: process.pid,
    ownerStartedAt: now,
    heartbeatAt: now,
    leaseExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(),
  };
}
