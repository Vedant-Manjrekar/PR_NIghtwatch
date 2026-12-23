import type Database from "better-sqlite3";
import { CiChecksRepository } from "@/db/repositories/ci-checks";
import { summarizeCiChecks } from "@/lib/ci-status";
import type { EligiblePr } from "@/lib/runner/types";

const ACTIVE_ORCHESTRATION_STATUSES = [
  "queued",
  "running",
  "waiting_approval",
  "interrupted",
];

const ACTIVE_RUN_SQL = `SELECT DISTINCT pr_number AS value FROM orchestration_runs
   WHERE pr_number IS NOT NULL
     AND status IN (${ACTIVE_ORCHESTRATION_STATUSES.map(() => "?").join(", ")})`;

export interface EligibilityResult {
  eligible: EligiblePr[];
  skipped: {
    failingWithoutChecks: number;
    activeOrchestrationRun: number;
    pendingPushIntent: number;
    activeRunnerJob: number;
    closedOrMissing: number;
  };
}

function queryDistinctPrNumbers(
  db: Database.Database,
  sql: string,
  ...params: unknown[]
): Set<number> {
  const rows = db.prepare(sql).all(...params) as Array<{ value: number }>;
  return new Set(rows.map((row) => row.value));
}

/**
 * Selects open pull requests whose current head SHA has failing CI and that
 * are safe to hand to the fix workflow:
 * - no queued/running/waiting_approval/interrupted orchestration run;
 * - no unresolved (pending) push intent for the PR;
 * - no pending/running runner job for the PR (prevents duplicate fixes).
 */
export function findEligibleFailingPrs(
  db: Database.Database,
  limit: number
): EligibilityResult {
  const skipped: EligibilityResult["skipped"] = {
    failingWithoutChecks: 0,
    activeOrchestrationRun: 0,
    pendingPushIntent: 0,
    activeRunnerJob: 0,
    closedOrMissing: 0,
  };

  const prs = db
    .prepare(
      `SELECT pr_number, head_sha FROM pull_requests
       WHERE state = 'open'
       ORDER BY pr_number ASC`
    )
    .all() as Array<{ pr_number: number; head_sha: string }>;

  if (prs.length === 0) {
    return { eligible: [], skipped };
  }

  const activeRunPrs = queryDistinctPrNumbers(
    db,
    ACTIVE_RUN_SQL,
    ...ACTIVE_ORCHESTRATION_STATUSES
  );
  const pendingIntentPrs = queryDistinctPrNumbers(
    db,
    "SELECT DISTINCT pr_number AS value FROM push_intents WHERE status = 'pending'"
  );
  const activeJobPrs = queryDistinctPrNumbers(
    db,
    "SELECT DISTINCT pr_number AS value FROM runner_jobs WHERE status IN ('pending', 'running')"
  );

  const ciChecks = new CiChecksRepository(db);
  const eligible: EligiblePr[] = [];

  for (const pr of prs) {
    if (!pr.head_sha || pr.head_sha.trim().length === 0) {
      skipped.closedOrMissing += 1;
      continue;
    }
    if (activeRunPrs.has(pr.pr_number)) {
      skipped.activeOrchestrationRun += 1;
      continue;
    }
    if (pendingIntentPrs.has(pr.pr_number)) {
      skipped.pendingPushIntent += 1;
      continue;
    }
    if (activeJobPrs.has(pr.pr_number)) {
      skipped.activeRunnerJob += 1;
      continue;
    }

    const checks = ciChecks.findByPrNumber(pr.pr_number, pr.head_sha);
    const summary = summarizeCiChecks(checks);
    if (summary.overallStatus !== "failing") {
      if (summary.overallStatus === "none") {
        skipped.failingWithoutChecks += 1;
      }
      continue;
    }

    eligible.push({ prNumber: pr.pr_number, headSha: pr.head_sha });
    if (eligible.length >= limit) {
      break;
    }
  }

  return { eligible, skipped };
}