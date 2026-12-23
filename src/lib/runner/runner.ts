import type Database from "better-sqlite3";
import type { AppConfig } from "@/config/env";
import type { Clock } from "@/lib/recovery/clock";
import { RunnerJobQueue } from "@/lib/runner/job-queue";
import { findEligibleFailingPrs } from "@/lib/runner/eligibility";
import { DiskGuard } from "@/lib/runner/disk-guard";
import { RunnerHealthServer } from "@/lib/runner/health-server";
import type { GitHubRateLimiter } from "@/lib/runner/rate-limit";
import type { RunnerLogger } from "@/lib/runner/structured-logger";
import { WorkspaceGarbageCollector } from "@/lib/runner/workspace-gc";
import {
  RUNNER_JOB_TYPE,
  type CircuitBreakerState,
  type CycleSummary,
  type LastCycleSummary,
  type RunnerHealthSnapshot,
  type RunnerJob,
  type RateLimitSnapshot,
  type WorkerState,
  type WorkflowRunnerFn,
} from "@/lib/runner/types";

export class JobBudgetExceededError extends Error {
  constructor(budgetMs: number) {
    super(`Workflow execution exceeded the bounded budget of ${budgetMs}ms`);
    this.name = "JobBudgetExceededError";
  }
}

const DEFAULT_SLEEP = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Upper bound on a single scheduling sleep so shutdown signals land quickly. */
const LOOP_SLEEP_CHUNK_MS = 1_000;

const EMPTY_RATE_LIMIT_SNAPSHOT: RateLimitSnapshot = {
  limit: null,
  remaining: null,
  resetAt: null,
  blockedUntil: null,
  blocked: false,
  throttledResponses: 0,
  retryAfterSeen: 0,
  lastObservedAt: null,
};

export interface SupervisedRunnerOptions {
  db: Database.Database;
  config: AppConfig;
  clock: Clock;
  logger: RunnerLogger;
  instanceId: string;
  /** Pulls fresh PR/CI state from GitHub. Injected for tests; guarded fetch in prod. */
  sync: () => Promise<unknown>;
  /**
   * Starts the Omega workflow (investigation → coding → verification →
   * SonarQube gate) for one PR. Production passes runPrNightwatchWorkflow.
   * The runner must never wire a resume/approval function here.
   */
  workflowRunner: WorkflowRunnerFn;
  sleep?: (ms: number) => Promise<void>;
  jobQueue?: RunnerJobQueue;
  diskGuard?: DiskGuard | null;
  workspaceGc?: WorkspaceGarbageCollector | null;
  healthServer?: RunnerHealthServer | null;
  rateLimiter?: GitHubRateLimiter | null;
  /** Register SIGTERM/SIGINT handlers. Tests disable this. */
  registerSignals?: boolean;
  onCycleComplete?: (summary: CycleSummary) => void;
  onJobSettled?: (job: RunnerJob) => void;
}

interface WorkerSlot {
  workerId: number;
  state: "idle" | "running";
  currentJob: WorkerState["currentJob"];
}

/**
 * Six-hour supervised autonomous runner.
 *
 * Safety invariants:
 * - only starts NEW workflows via the injected workflowRunner; never resumes,
 *   approves, rejects, or merges anything;
 * - the workflow itself stops at the mandatory human approval gate;
 * - duplicate fixes are prevented by the (job type, PR, head SHA) queue key,
 *   per-PR serialization, and eligibility guards;
 * - budget-exceeded jobs are terminal — the abandoned workflow is left to
 *   Task 6.2 reconciliation and is never auto-retried;
 * - shutdown drains bounded, then leaves running job leases to expire so
 *   crash recovery (never push retry) owns the outcome.
 */
export class SupervisedRunner {
  private readonly options: SupervisedRunnerOptions;
  private readonly jobQueue: RunnerJobQueue;
  private readonly diskGuard: DiskGuard | null;
  private readonly workspaceGc: WorkspaceGarbageCollector | null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly workers = new Map<number, WorkerSlot>();
  private readonly activeWorkers = new Set<Promise<void>>();
  private workerCounter = 0;

  private started = false;
  private stopping = false;
  private stopped = false;
  private startedAt: string | null = null;
  private lastPollAt: string | null = null;
  private nextPollAtMs: number | null = null;
  private pollCount = 0;
  private consecutiveCycleFailures = 0;
  private breakerState: CircuitBreakerState = "closed";
  private breakerOpenedAt: string | null = null;
  private breakerCooldownUntilMs: number | null = null;
  private lastError: RunnerHealthSnapshot["lastError"] = null;
  private lastCycle: LastCycleSummary | null = null;
  private loopPromise: Promise<void> | null = null;
  private signalHandlers: Array<{
    signal: "SIGTERM" | "SIGINT";
    handler: () => void;
  }> = [];

  constructor(options: SupervisedRunnerOptions) {
    this.options = options;
    this.jobQueue = options.jobQueue ?? new RunnerJobQueue(options.db);
    this.diskGuard =
      options.diskGuard === undefined
        ? new DiskGuard({
            dbPath: options.config.databasePath,
            workspacesDir: options.config.workspacesDir,
            minFreeBytes: options.config.runnerDiskMinFreeBytes,
            walMaxBytes: options.config.runnerWalMaxBytes,
            db: options.db,
            clock: options.clock,
            logger: options.logger,
          })
        : options.diskGuard;
    this.workspaceGc =
      options.workspaceGc === undefined
        ? new WorkspaceGarbageCollector({
            workspacesDir: options.config.workspacesDir,
            ttlMs: options.config.runnerWorkspaceGcTtlMs,
            maxWorkspaces: options.config.runnerWorkspaceGcMaxWorkspaces,
            enabled: options.config.runnerWorkspaceGcEnabled,
            db: options.db,
            clock: options.clock,
            logger: options.logger,
          })
        : options.workspaceGc;
    this.sleep = options.sleep ?? DEFAULT_SLEEP;
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    this.stopping = false;
    this.stopped = false;
    this.startedAt = this.options.clock.now();

    const recovered = this.jobQueue.recoverExpiredLeases(this.options.clock.now());
    if (recovered > 0) {
      this.options.logger.info("runner.recovered_expired_job_leases", { recovered });
    }

    if (this.options.config.allowAutonomousPush) {
      // The runner never pushes; the push agent still requires human approval.
      this.options.logger.warn("runner.allow_autonomous_push_is_enabled", {
        note: "Runner never resumes or pushes; push remains behind human approval.",
      });
    }

    if (this.options.registerSignals !== false) {
      this.registerSignalHandlers();
    }

    if (this.options.healthServer) {
      try {
        await this.options.healthServer.start();
      } catch (error) {
        this.options.logger.warn("runner.health_server_start_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.options.logger.info("runner.started", {
      pollIntervalMs: this.options.config.runnerPollIntervalMs,
      workerConcurrency: this.options.config.runnerWorkerConcurrency,
      jobAttemptCap: this.options.config.runnerJobAttemptCap,
      jobBudgetMs: this.options.config.runnerJobBudgetMs,
    });

    this.loopPromise = this.loop().catch((error) => {
      this.options.logger.error("runner.loop_crashed", {
        error: error instanceof Error ? error.message : String(error),
      });
      this.lastError = {
        message: error instanceof Error ? error.message : String(error),
        at: this.options.clock.now(),
        phase: "loop",
      };
    });
  }

  /**
   * Graceful shutdown: stop scheduling, drain in-flight jobs within the
   * bounded drain window, then release the health endpoint and signal
   * handlers. Pending approvals and push intents are never modified.
   */
  async stop(reason = "manual"): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (!this.started) {
      this.stopped = true;
      return;
    }
    this.stopping = true;
    this.options.logger.info("runner.shutdown_started", { reason });

    const drainMs = this.options.config.runnerShutdownDrainMs;
    const drained = await this.drainWorkers(drainMs);
    if (!drained) {
      // Bounded drain expired: running jobs keep their DB leases, which will
      // expire and be recovered by startup recovery / Task 6.2 reconciliation.
      // The runner never auto-retries a push during recovery.
      this.options.logger.warn("runner.shutdown_drain_expired", {
        drainMs: this.options.config.runnerShutdownDrainMs,
        note: "Running job leases left to expire; recovery owns the outcome.",
      });
      this.lastError = {
        message: "Shutdown drain expired with jobs still running",
        at: this.options.clock.now(),
        phase: "shutdown",
      };
    }

    if (this.loopPromise) {
      // Bound the loop join as well: an in-flight cycle can only outlive the
      // drain window if the network hangs, and shutdown must stay bounded.
      let loopTimer: ReturnType<typeof setTimeout> | null = null;
      const loopBound = new Promise<"bound">((resolve) => {
        loopTimer = setTimeout(() => resolve("bound"), drainMs);
        loopTimer.unref?.();
      });
      const loopDone = this.loopPromise.then(
        () => "done" as const,
        () => "done" as const
      );
      await Promise.race([loopDone, loopBound]);
      if (loopTimer) {
        clearTimeout(loopTimer);
      }
      this.loopPromise = null;
    }

    if (this.options.healthServer) {
      await this.options.healthServer.stop().catch(() => undefined);
    }
    this.removeSignalHandlers();

    this.stopped = true;
    this.options.logger.info("runner.shutdown_complete", {
      reason,
      drained,
      pollCount: this.pollCount,
    });
  }

  isRunning(): boolean {
    return this.started && !this.stopped;
  }

  /**
   * One polling cycle: disk guard → circuit breaker → GitHub sync →
   * eligibility scan → job enqueue → workspace GC → worker pump.
   */
  async runCycle(): Promise<CycleSummary> {
    const startedAtMs = this.options.clock.nowMs();
    const startedAt = this.options.clock.now();
    if (this.startedAt === null) {
      // Supports --once mode and clock-driven tests that bypass start().
      this.startedAt = startedAt;
    }
    this.pollCount += 1;
    this.nextPollAtMs = startedAtMs + this.options.config.runnerPollIntervalMs;
    this.lastPollAt = startedAt;

    const summary: CycleSummary = {
      startedAt,
      finishedAt: startedAt,
      durationMs: 0,
      synced: false,
      enqueued: 0,
      skippedExisting: 0,
      errors: [],
      blockedReason: null,
    };
    this.lastCycle = summary;

    try {
      if (this.diskGuard) {
        const disk = await this.diskGuard.check();
        if (!disk.ok) {
          summary.blockedReason = "disk_guard";
          summary.errors.push(...disk.reasons);
          this.lastError = {
            message: disk.reasons.join("; "),
            at: startedAt,
            phase: "disk_guard",
          };
          return this.finalizeCycle(summary, startedAtMs, false);
        }
      }

      if (this.breakerState === "open") {
        const nowMs = this.options.clock.nowMs();
        if (this.breakerCooldownUntilMs !== null && nowMs < this.breakerCooldownUntilMs) {
          summary.blockedReason = "circuit_open";
          return this.finalizeCycle(summary, startedAtMs, false);
        }
        this.breakerState = "half_open";
        this.options.logger.info("runner.circuit_half_open", {});
      }

      try {
        await this.options.sync();
        summary.synced = true;
      } catch (error) {
        throw error;
      }

      const { eligible } = findEligibleFailingPrs(
        this.options.db,
        this.options.config.runnerMaxJobsPerCycle
      );
      for (const pr of eligible) {
        const { created } = this.jobQueue.enqueueIfMissing({
          prNumber: pr.prNumber,
          headSha: pr.headSha,
          maxAttempts: this.options.config.runnerJobAttemptCap,
          now: this.options.clock.now(),
        });
        if (created) {
          summary.enqueued += 1;
          this.options.logger.info("runner.job_enqueued", {
            prNumber: pr.prNumber,
            headSha: pr.headSha,
            jobType: RUNNER_JOB_TYPE,
          });
        } else {
          summary.skippedExisting += 1;
        }
      }

      if (this.workspaceGc) {
        const gc = this.workspaceGc.run();
        if (gc.errors.length > 0) {
          summary.errors.push(...gc.errors);
        }
      }

      this.consecutiveCycleFailures = 0;
      if (this.breakerState === "half_open") {
        this.breakerState = "closed";
        this.breakerOpenedAt = null;
        this.breakerCooldownUntilMs = null;
        this.options.logger.info("runner.circuit_closed", {});
      }
      this.lastError = null;
      return this.finalizeCycle(summary, startedAtMs, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      summary.errors.push(message);
      this.consecutiveCycleFailures += 1;
      this.lastError = { message, at: this.options.clock.now(), phase: "cycle" };
      this.options.logger.error("runner.cycle_failed", {
        error: message,
        consecutiveCycleFailures: this.consecutiveCycleFailures,
      });
      if (
        this.consecutiveCycleFailures >= this.options.config.runnerCycleFailureThreshold &&
        this.breakerState !== "open"
      ) {
        this.breakerState = "open";
        this.breakerOpenedAt = this.options.clock.now();
        this.breakerCooldownUntilMs =
          this.options.clock.nowMs() + this.options.config.runnerCircuitCooldownMs;
        this.options.logger.error("runner.circuit_opened", {
          consecutiveCycleFailures: this.consecutiveCycleFailures,
          cooldownMs: this.options.config.runnerCircuitCooldownMs,
        });
      }
      return this.finalizeCycle(summary, startedAtMs, false);
    }
  }

  /**
   * Waits until no workers are active; resolves false if the wall-clock
   * bound expires. The drain deadline is a safety bound, so it uses a real
   * timer (unref'd so it never keeps the process alive).
   */
  async drainWorkers(timeoutMs: number): Promise<boolean> {
    if (this.activeWorkers.size === 0) {
      return true;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    });
    const allDone = Promise.allSettled([...this.activeWorkers]).then(() => "done");
    const outcome = await Promise.race([allDone, timedOut]);
    if (timer) {
      clearTimeout(timer);
    }
    return outcome === "done" && this.activeWorkers.size === 0;
  }

  healthSnapshot(): RunnerHealthSnapshot {
    const nowMs = this.options.clock.nowMs();
    const startedAtMs = this.startedAt ? Date.parse(this.startedAt) : null;
    return {
      status: this.stopped
        ? "stopped"
        : this.stopping
          ? "draining"
          : this.started
            ? "running"
            : "starting",
      instanceId: this.options.instanceId,
      startedAt: this.startedAt,
      uptimeMs: startedAtMs !== null ? Math.max(0, nowMs - startedAtMs) : null,
      lastPollAt: this.lastPollAt,
      nextPollAt:
        this.nextPollAtMs !== null ? new Date(this.nextPollAtMs).toISOString() : null,
      pollCount: this.pollCount,
      consecutiveCycleFailures: this.consecutiveCycleFailures,
      circuitBreaker: {
        state: this.breakerState,
        openedAt: this.breakerOpenedAt,
        cooldownUntil:
          this.breakerCooldownUntilMs !== null
            ? new Date(this.breakerCooldownUntilMs).toISOString()
            : null,
      },
      queue: this.jobQueue.counts(),
      workers: [...this.workers.values()].map((worker) => ({
        workerId: worker.workerId,
        state: worker.state,
        currentJob: worker.currentJob,
      })),
      lastError: this.lastError,
      rateLimit: this.options.rateLimiter?.snapshot() ?? EMPTY_RATE_LIMIT_SNAPSHOT,
      diskGuard: this.diskGuard?.lastSnapshot() ?? {
        ok: true,
        checkedAt: null,
        freeBytes: null,
        minFreeBytes: this.options.config.runnerDiskMinFreeBytes,
        walBytes: null,
        walMaxBytes: this.options.config.runnerWalMaxBytes,
        walCheckpointAttempted: false,
        reasons: [],
      },
      lastCycle: this.lastCycle,
    };
  }

  private finalizeCycle(
    summary: CycleSummary,
    startedAtMs: number,
    success: boolean
  ): CycleSummary {
    summary.finishedAt = this.options.clock.now();
    summary.durationMs = Math.max(0, this.options.clock.nowMs() - startedAtMs);
    this.lastCycle = summary;
    if (success) {
      this.pumpWorkers();
    }
    this.options.logger.info("runner.cycle_complete", {
      synced: summary.synced,
      enqueued: summary.enqueued,
      skippedExisting: summary.skippedExisting,
      blockedReason: summary.blockedReason,
      errors: summary.errors.length,
      durationMs: summary.durationMs,
    });
    this.options.onCycleComplete?.(summary);
    return summary;
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      await this.runCycle();
      if (this.stopping) {
        break;
      }
      // Sleep in bounded chunks so SIGTERM/SIGINT is noticed quickly.
      while (!this.stopping) {
        const remainingMs =
          this.nextPollAtMs !== null
            ? this.nextPollAtMs - this.options.clock.nowMs()
            : this.options.config.runnerPollIntervalMs;
        if (remainingMs <= 0) {
          break;
        }
        await this.sleep(Math.min(remainingMs, LOOP_SLEEP_CHUNK_MS));
      }
    }
  }

  private pumpWorkers(): void {
    const concurrency = this.options.config.runnerWorkerConcurrency;
    while (this.activeWorkers.size < concurrency && !this.stopping) {
      const workerId = this.workerCounter;
      this.workerCounter += 1;
      this.workers.set(workerId, { workerId, state: "idle", currentJob: null });
      const promise = this.workerLoop(workerId);
      this.activeWorkers.add(promise);
      void promise.finally(() => {
        this.activeWorkers.delete(promise);
      });
    }
  }

  private async workerLoop(workerId: number): Promise<void> {
    while (!this.stopping) {
      const job = this.jobQueue.claimNext({
        ownerId: this.options.instanceId,
        now: this.options.clock.now(),
        leaseMs: this.options.config.runnerJobLeaseMs,
      });
      if (!job) {
        break;
      }
      await this.executeJob(workerId, job);
    }
    const slot = this.workers.get(workerId);
    if (slot) {
      slot.state = "idle";
      slot.currentJob = null;
    }
  }

  private async executeJob(workerId: number, job: RunnerJob): Promise<void> {
    const slot = this.workers.get(workerId);
    if (slot) {
      slot.state = "running";
      slot.currentJob = {
        id: job.id,
        prNumber: job.prNumber,
        headSha: job.headSha,
        startedAt: this.options.clock.now(),
      };
    }
    this.options.logger.info("runner.job_claimed", {
      jobId: job.id,
      prNumber: job.prNumber,
      headSha: job.headSha,
      attempt: job.attempts,
      maxAttempts: job.maxAttempts,
      workerId,
    });

    const budgetMs = this.options.config.runnerJobBudgetMs;
    let budgetTimer: ReturnType<typeof setTimeout> | null = null;
    const budgetPromise = new Promise<never>((_resolve, reject) => {
      budgetTimer = setTimeout(() => {
        reject(new JobBudgetExceededError(budgetMs));
      }, budgetMs);
    });

    try {
      const workPromise = this.options.workflowRunner({
        prNumber: job.prNumber,
        findingIndex: 0,
        db: this.options.db,
        clock: this.options.clock,
        instanceId: this.options.instanceId,
      });
      // If the budget wins the race, the abandoned workflow may still settle;
      // swallow its late rejection (omega indexing/reconciliation records it).
      void workPromise.catch(() => undefined);

      const result = await Promise.race([workPromise, budgetPromise]);
      if (budgetTimer) {
        clearTimeout(budgetTimer);
      }
      const workspaceId = extractWorkspaceId(result);
      if (result.status === "waiting") {
        // Mandatory human approval gate reached. The runner stops here; it
        // never resumes, approves, rejects, or merges.
        this.jobQueue.complete({
          id: job.id,
          outcome: "stopped_at_approval",
          omegaRunId: result.runId,
          workspaceId,
          now: this.options.clock.now(),
        });
        this.options.logger.info("runner.job_stopped_at_approval", {
          jobId: job.id,
          prNumber: job.prNumber,
          omegaRunId: result.runId,
        });
      } else if (result.status === "succeeded") {
        this.jobQueue.complete({
          id: job.id,
          outcome: "completed",
          omegaRunId: result.runId,
          workspaceId,
          now: this.options.clock.now(),
        });
        this.options.logger.info("runner.job_completed", {
          jobId: job.id,
          prNumber: job.prNumber,
          omegaRunId: result.runId,
        });
      } else {
        this.jobQueue.fail({
          id: job.id,
          error: `Workflow ended with status '${result.status}'`,
          now: this.options.clock.now(),
          nowMs: this.options.clock.nowMs(),
          backoffBaseMs: this.options.config.runnerJobBackoffBaseMs,
          backoffMaxMs: this.options.config.runnerJobBackoffMaxMs,
        });
        this.options.logger.warn("runner.job_failed", {
          jobId: job.id,
          prNumber: job.prNumber,
          status: result.status,
        });
      }
    } catch (error) {
      if (budgetTimer) {
        clearTimeout(budgetTimer);
      }
      if (error instanceof JobBudgetExceededError) {
        this.jobQueue.failBudgetExceeded({
          id: job.id,
          error: error.message,
          now: this.options.clock.now(),
        });
        this.options.logger.error("runner.job_budget_exceeded", {
          jobId: job.id,
          prNumber: job.prNumber,
          budgetMs,
          note: "Terminal for this job key; reconciliation owns the abandoned run.",
        });
      } else {
        this.jobQueue.fail({
          id: job.id,
          error: error instanceof Error ? error.message : String(error),
          now: this.options.clock.now(),
          nowMs: this.options.clock.nowMs(),
          backoffBaseMs: this.options.config.runnerJobBackoffBaseMs,
          backoffMaxMs: this.options.config.runnerJobBackoffMaxMs,
        });
        this.options.logger.error("runner.job_error", {
          jobId: job.id,
          prNumber: job.prNumber,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (slot) {
        slot.state = "idle";
        slot.currentJob = null;
      }
      const settled = this.jobQueue.findById(job.id);
      if (settled) {
        this.options.onJobSettled?.(settled);
      }
    }
  }

  private registerSignalHandlers(): void {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const handler = () => {
        void this.stop(`signal_${signal}`);
      };
      process.on(signal, handler);
      this.signalHandlers.push({ signal, handler });
    }
  }

  private removeSignalHandlers(): void {
    for (const { signal, handler } of this.signalHandlers) {
      process.removeListener(signal, handler);
    }
    this.signalHandlers = [];
  }
}

function extractWorkspaceId(result: {
  steps?: ReadonlyArray<{ nodeId: string; status: string; output?: unknown }>;
}): string | null {
  if (!result.steps) {
    return null;
  }
  for (let index = result.steps.length - 1; index >= 0; index -= 1) {
    const step = result.steps[index];
    const output = step.output;
    if (typeof output !== "object" || output === null) {
      continue;
    }
    const content = (output as { content?: unknown }).content;
    const source =
      typeof content === "object" && content !== null ? content : output;
    const workspaceId = (source as { workspaceId?: unknown }).workspaceId;
    if (typeof workspaceId === "string" && workspaceId.trim().length > 0) {
      return workspaceId;
    }
  }
  return null;
}