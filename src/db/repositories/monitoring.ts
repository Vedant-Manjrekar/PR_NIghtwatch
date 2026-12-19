import type Database from "better-sqlite3";
import type { PrMonitorEvent, PrMonitorSummary } from "@/lib/agents/pr-monitor/types";
import type { NormalizedCiStatus } from "@/types/domain";

export interface PreviousMonitoredPrState {
  prNumber: number;
  headSha: string;
}

export interface RecordMonitoringEventInput {
  prNumber: number;
  headSha: string;
  eventType: PrMonitorEvent;
  overallStatus: NormalizedCiStatus | "none";
  runId: number;
  now: string;
}

export class MonitoringRepository {
  constructor(private readonly db: Database.Database) {}

  createRun(startedAt: string, agent = "pr-monitor"): number {
    const result = this.db
      .prepare(
        `INSERT INTO monitoring_runs (agent, status, started_at)
         VALUES (?, 'running', ?)`
      )
      .run(agent, startedAt);
    return Number(result.lastInsertRowid);
  }

  completeRun(
    runId: number,
    summary: PrMonitorSummary,
    reportJson: string,
    completedAt: string
  ): void {
    this.db
      .prepare(
        `UPDATE monitoring_runs
         SET status = 'completed',
             total_prs = @totalPRs,
             failing = @failing,
             passing = @passing,
             pending = @pending,
             new_prs = @newPRs,
             updated_prs = @updatedPRs,
             report_json = @reportJson,
             completed_at = @completedAt
         WHERE id = @runId`
      )
      .run({
        runId,
        totalPRs: summary.totalPRs,
        failing: summary.failing,
        passing: summary.passing,
        pending: summary.pending,
        newPRs: summary.newPRs,
        updatedPRs: summary.updatedPRs,
        reportJson,
        completedAt,
      });
  }

  failRun(runId: number, errorMessage: string, completedAt: string): void {
    this.db
      .prepare(
        `UPDATE monitoring_runs
         SET status = 'failed',
             error_message = ?,
             completed_at = ?
         WHERE id = ?`
      )
      .run(errorMessage, completedAt, runId);
  }

  getLatestMonitoredHeadShas(): Map<number, string> {
    const rows = this.db
      .prepare(
        `SELECT e.pr_number, e.head_sha
         FROM monitoring_events e
         INNER JOIN (
           SELECT pr_number, MAX(id) AS max_id
           FROM monitoring_events
           GROUP BY pr_number
         ) latest ON latest.max_id = e.id`
      )
      .all() as Array<{ pr_number: number; head_sha: string }>;

    const map = new Map<number, string>();
    for (const row of rows) {
      map.set(row.pr_number, row.head_sha);
    }
    return map;
  }

  recordEventsDeduplicated(events: RecordMonitoringEventInput[]): void {
    if (events.length === 0) {
      return;
    }

    const stmt = this.db.prepare(
      `INSERT INTO monitoring_events (
        pr_number, head_sha, event_type, overall_status,
        first_seen_run_id, last_seen_run_id, created_at, updated_at
      ) VALUES (
        @prNumber, @headSha, @eventType, @overallStatus,
        @runId, @runId, @now, @now
      )
      ON CONFLICT(pr_number, head_sha, event_type) DO UPDATE SET
        overall_status = excluded.overall_status,
        last_seen_run_id = excluded.last_seen_run_id,
        updated_at = excluded.updated_at`
    );

    for (const event of events) {
      stmt.run(event);
    }
  }
}
