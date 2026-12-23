import type Database from "better-sqlite3";
import type { CiCheckKind, CiCheckRecord, NormalizedCiStatus } from "@/types/domain";

interface CiCheckRow {
  id: number;
  pr_number: number;
  github_check_id: number;
  head_sha: string;
  name: string;
  app_name: string | null;
  app_slug: string | null;
  check_kind: CiCheckKind;
  status: string;
  conclusion: string | null;
  normalized_status: NormalizedCiStatus;
  details_url: string | null;
  started_at: string | null;
  completed_at: string | null;
  synced_at: string;
}

export interface UpsertCiCheckInput {
  prNumber: number;
  githubCheckId: number;
  headSha: string;
  name: string;
  appName: string | null;
  appSlug?: string | null;
  checkKind?: CiCheckKind;
  status: string;
  conclusion: string | null;
  normalizedStatus: NormalizedCiStatus;
  detailsUrl: string | null;
  startedAt: string | null;
  completedAt: string | null;
  syncedAt: string;
}

function mapRow(row: CiCheckRow): CiCheckRecord {
  return {
    id: row.id,
    prNumber: row.pr_number,
    githubCheckId: row.github_check_id,
    headSha: row.head_sha,
    name: row.name,
    appName: row.app_name,
    appSlug: row.app_slug ?? null,
    checkKind: row.check_kind ?? "ci",
    status: row.status,
    conclusion: row.conclusion,
    normalizedStatus: row.normalized_status,
    detailsUrl: row.details_url,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    syncedAt: row.synced_at,
  };
}

export class CiChecksRepository {
  constructor(private readonly db: Database.Database) {}

  findByPrNumber(prNumber: number, headSha?: string): CiCheckRecord[] {
    const rows = headSha
      ? (this.db
          .prepare(
            `SELECT * FROM ci_checks
             WHERE pr_number = ? AND head_sha = ?
             ORDER BY name ASC, github_check_id ASC`
          )
          .all(prNumber, headSha) as CiCheckRow[])
      : (this.db
          .prepare(
            `SELECT * FROM ci_checks
             WHERE pr_number = ?
             ORDER BY name ASC, github_check_id ASC`
          )
          .all(prNumber) as CiCheckRow[]);

    return rows.map(mapRow);
  }

  findAllForPrNumbers(prNumbers: number[]): CiCheckRecord[] {
    if (prNumbers.length === 0) {
      return [];
    }
    const placeholders = prNumbers.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM ci_checks
         WHERE pr_number IN (${placeholders})
         ORDER BY pr_number ASC, name ASC`
      )
      .all(...prNumbers) as CiCheckRow[];
    return rows.map(mapRow);
  }

  replaceForPrCommit(prNumber: number, headSha: string, checks: UpsertCiCheckInput[]): void {
    this.db
      .prepare("DELETE FROM ci_checks WHERE pr_number = ? AND head_sha = ?")
      .run(prNumber, headSha);

    if (checks.length === 0) {
      return;
    }

    const insertStmt = this.db.prepare(
      `INSERT INTO ci_checks (
        pr_number, github_check_id, head_sha, name, app_name, app_slug, check_kind,
        status, conclusion, normalized_status, details_url,
        started_at, completed_at, synced_at
      ) VALUES (
        @prNumber, @githubCheckId, @headSha, @name, @appName, @appSlug, @checkKind,
        @status, @conclusion, @normalizedStatus, @detailsUrl,
        @startedAt, @completedAt, @syncedAt
      )
      ON CONFLICT(pr_number, github_check_id) DO UPDATE SET
        head_sha = excluded.head_sha,
        name = excluded.name,
        app_name = excluded.app_name,
        app_slug = excluded.app_slug,
        check_kind = excluded.check_kind,
        status = excluded.status,
        conclusion = excluded.conclusion,
        normalized_status = excluded.normalized_status,
        details_url = excluded.details_url,
        started_at = excluded.started_at,
        completed_at = excluded.completed_at,
        synced_at = excluded.synced_at`
    );

    for (const check of checks) {
      insertStmt.run({
        ...check,
        appSlug: check.appSlug ?? null,
        checkKind: check.checkKind ?? "ci",
        prNumber,
        headSha: check.headSha || headSha,
      });
    }
  }
}
