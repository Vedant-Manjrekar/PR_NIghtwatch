import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config/env";
import { getDb } from "../src/db/client";
import { GitHubClient } from "../src/services/github-client";
import { SyncService } from "../src/services/sync-service";
import { createInstanceId } from "../src/lib/recovery/ids";
import { systemClock } from "../src/lib/recovery/clock";
import {
  SupervisedRunner,
  RunnerLogger,
  GitHubRateLimiter,
  createGuardedFetch,
  RunnerHealthServer,
} from "../src/lib/runner";
import { runPrNightwatchWorkflow } from "../omega/run";
import { ensureRecentReports } from "../src/lib/reports/nightly-report";

interface CliArgs {
  once: boolean;
  help: boolean;
}

const HELP = `Usage: npm run runner -- [options]

Supervised autonomous runner (Task 6.3). Polls GitHub, queues fix jobs for
eligible failing PRs, and starts the Omega workflow for each job. Workflows
always stop at the mandatory human approval gate; the runner never resumes,
approves, rejects, merges, or pushes.

Options:
  --once        Run a single poll cycle (then drain workers and exit)
  --help, -h    Show this help

Configuration is read from environment variables (see .env.example, RUNNER_*).
`;

function parseCliArgs(argv: string[]): CliArgs {
  const parsed: CliArgs = { once: false, help: false };
  for (const arg of argv) {
    if (arg === "--once") {
      parsed.once = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return parsed;
}

export async function main(argv: string[]): Promise<void> {
  const cli = parseCliArgs(argv);
  if (cli.help) {
    console.log(HELP);
    return;
  }

  const config = loadConfig();
  const instanceId = createInstanceId();
  const db = getDb(config.databasePath);

  const logger = RunnerLogger.createFromFile({
    filePath: config.runnerLogFile,
    maxBytes: config.runnerLogMaxBytes,
    maxFiles: config.runnerLogMaxFiles,
    stdout: config.runnerLogStdout,
    instanceId,
  });

  const rateLimiter = new GitHubRateLimiter();
  const guarded = createGuardedFetch({
    fetchImpl: fetch,
    limiter: rateLimiter,
    maxRetries: config.runnerGithubMaxRetries,
    backoffBaseMs: config.runnerGithubBackoffBaseMs,
    backoffMaxMs: config.runnerGithubBackoffMaxMs,
    maxRateWaitMs: config.runnerGithubMaxRateWaitMs,
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
    logger,
  });

  const githubClient = new GitHubClient(config, guarded.fetch);
  const syncService = new SyncService(db, githubClient, config);

  let runnerRef: SupervisedRunner | null = null;
  const healthServer = config.runnerHealthEnabled && config.runnerHealthPort > 0
    ? new RunnerHealthServer({
        host: config.runnerHealthHost,
        port: config.runnerHealthPort,
        getSnapshot: () => {
          if (!runnerRef) {
            throw new Error("Health snapshot requested before runner initialization");
          }
          return runnerRef.healthSnapshot();
        },
        onError: (error) => {
          logger.warn("runner.health_server_error", {
            error: error instanceof Error ? error.message : String(error),
          });
        },
      })
    : null;

  const runner = new SupervisedRunner({
    db,
    config,
    clock: systemClock,
    logger,
    instanceId,
    sync: () => syncService.syncPullRequests({ includeLogs: false }),
    // The runner only ever STARTS workflows; resumption after the approval
    // gate is a separate, explicitly human-triggered operation (omega:run
    // --resume <runId> --approve|--reject). Never wire resume here.
    workflowRunner: (options) => runPrNightwatchWorkflow(options),
    // Idempotent nightly reporting: after every cycle, backfill any missing
    // completed-day reports inside the lookback window. Local DB work only —
    // no GitHub calls, no duplicates (UNIQUE report_date), missed schedules
    // are caught up automatically on the next cycle.
    onCycleComplete: () => {
      const result = ensureRecentReports({
        db,
        source: "runner",
        lookbackDays: config.reportLookbackDays,
        config,
      });
      for (const date of result.createdDates) {
        logger.info("runner.nightly_report_generated", {
          reportDate: date,
          timezone: result.timezone,
        });
      }
      for (const error of result.errors) {
        logger.warn("runner.nightly_report_error", { error });
      }
    },
    healthServer,
    rateLimiter,
  });
  runnerRef = runner;

  if (cli.once) {
    await runner.runCycle();
    await runner.drainWorkers(config.runnerJobBudgetMs + 30_000);
    logger.info("runner.once_complete", { snapshot: runner.healthSnapshot() });
    logger.close();
    return;
  }

  await runner.start();
  logger.info("runner.ready", {
    healthPort: config.runnerHealthEnabled ? config.runnerHealthPort : null,
    pollIntervalMs: config.runnerPollIntervalMs,
    workerConcurrency: config.runnerWorkerConcurrency,
    allowAutonomousPush: config.allowAutonomousPush,
  });
}

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main(process.argv.slice(2))
    .then(() => {
      // Keep the process alive for the supervised loop; exit on fatal start errors.
    })
    .catch((error) => {
      console.error(
        `[runner] ${error instanceof Error ? error.message : String(error)}`
      );
      process.exitCode = 1;
    });
}