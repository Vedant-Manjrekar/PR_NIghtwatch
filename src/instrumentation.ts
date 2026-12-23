import type { WorkflowRunStore } from "@future-agi/omega-core";
import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "@/config/env";
import { getDb } from "@/db/client";
import type { Clock } from "@/lib/recovery/clock";
import {
  reconcileOrchestrationRuns,
  type ReconciliationReport,
} from "@/lib/recovery/reconciliation";
import {
  createRemoteHeadReader,
  type RemoteHeadReader,
} from "@/lib/recovery/remote-head";
import { ensureRecentReports } from "@/lib/reports/nightly-report";

export interface StartupReconciliationOptions {
  config?: AppConfig;
  db?: Database.Database;
  store?: Pick<WorkflowRunStore, "list" | "get">;
  remoteHeadReader?: RemoteHeadReader;
  clock?: Clock;
  ownerId?: string;
  /** Test-only escape hatch; production callers respect RECONCILIATION_ON_STARTUP. */
  force?: boolean;
}

let startupReconciliation: Promise<ReconciliationReport | null> | null = null;
let nightlyBackfillDone = false;
let startupInitialized = false;

function logFailure(error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[recovery] startup reconciliation failed: ${detail}`);
}

/**
 * Next.js instrumentation hook. Reconciliation is write-mode but metadata-only:
 * it never resumes a workflow, changes an approval, or calls a push agent.
 */
export function register(): void {
  if (startupInitialized) {
    return;
  }
  startupInitialized = true;
  const config = loadConfig();
  const db = getDb(config.databasePath);
  backfillNightlyReports(config, db);
  if (!config.reconcileOnStartup || startupReconciliation) {
    return;
  }
  startupReconciliation = runStartupReconciliation({ config, db }).catch((error) => {
    logFailure(error);
    return null;
  });
}

/**
 * Idempotent nightly-report backfill at server startup. Completes any day
 * missed while the runner was down; existing reports are never duplicated.
 * Runs at most once per process, like the startup reconciliation.
 */
function backfillNightlyReports(config: AppConfig, db: Database.Database): void {
  if (nightlyBackfillDone) {
    return;
  }
  nightlyBackfillDone = true;
  try {
    const result = ensureRecentReports({
      db,
      source: "startup",
      lookbackDays: config.reportLookbackDays,
      config,
    });
    for (const date of result.createdDates) {
      console.log(`[reports] nightly report generated for ${date}`);
    }
    for (const error of result.errors) {
      console.warn(`[reports] ${error}`);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[reports] nightly report backfill failed: ${detail}`);
  }
}

export async function runStartupReconciliation(
  options: StartupReconciliationOptions = {}
): Promise<ReconciliationReport | null> {
  const config = options.config ?? loadConfig();
  if (!config.reconcileOnStartup && !options.force) {
    return null;
  }

  const report = await reconcileOrchestrationRuns({
    db: options.db ?? getDb(config.databasePath),
    mode: "write",
    config,
    store: options.store,
    clock: options.clock,
    ownerId: options.ownerId,
    remoteHeadReader: options.remoteHeadReader ?? createRemoteHeadReader(config),
    onError: logFailure,
  });

  for (const error of report.errors) {
    console.warn(`[recovery] ${error}`);
  }
  return report;
}

/** Allows isolated tests to exercise repeated process startup. */
export function resetStartupReconciliationForTests(): void {
  startupReconciliation = null;
  nightlyBackfillDone = false;
  startupInitialized = false;
}
