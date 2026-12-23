import type Database from "better-sqlite3";
import type { VerificationReport } from "@/lib/agents/verification/types";

interface VerificationReportRow {
  id: number;
  pr_number: number;
  workspace_id: string;
  head_sha: string;
  overall_status: string;
  dependency_status: string;
  test_status: string;
  lint_status: string;
  fix_validation_status: string;
  report_json: string;
  created_at: string;
}

export interface PersistedVerificationRecord {
  id: number;
  prNumber: number;
  workspaceId: string;
  headSha: string;
  overallStatus: string;
  report: VerificationReport;
  createdAt: string;
}

export class VerificationsRepository {
  constructor(private readonly db: Database.Database) {}

  saveReport(report: VerificationReport): PersistedVerificationRecord {
    const reportJson = JSON.stringify(report);
    const result = this.db
      .prepare(
        `INSERT INTO verification_reports (
          pr_number, workspace_id, head_sha, overall_status,
          dependency_status, test_status, lint_status,
          fix_validation_status, report_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        report.prNumber,
        report.workspaceId,
        report.originalHeadSha,
        report.overallStatus,
        report.dependencyInstall.status,
        report.testResult.status,
        report.lintResult.status,
        report.fixValidation.status,
        reportJson,
        report.timestamp
      );

    return {
      id: Number(result.lastInsertRowid),
      prNumber: report.prNumber,
      workspaceId: report.workspaceId,
      headSha: report.originalHeadSha,
      overallStatus: report.overallStatus,
      report,
      createdAt: report.timestamp,
    };
  }

  findLatestByPrNumber(prNumber: number): PersistedVerificationRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM verification_reports
         WHERE pr_number = ?
         ORDER BY id DESC
         LIMIT 1`
      )
      .get(prNumber) as VerificationReportRow | undefined;

    return row ? this.mapRow(row) : null;
  }

  listByPrNumber(prNumber: number, limit = 20): PersistedVerificationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM verification_reports
         WHERE pr_number = ?
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(prNumber, limit) as VerificationReportRow[];

    return rows.map((row) => this.mapRow(row));
  }

  findLatestByPrAndWorkspace(
    prNumber: number,
    workspaceId: string
  ): PersistedVerificationRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM verification_reports
         WHERE pr_number = ? AND workspace_id = ?
         ORDER BY id DESC
         LIMIT 1`
      )
      .get(prNumber, workspaceId) as VerificationReportRow | undefined;

    return row ? this.mapRow(row) : null;
  }

  private mapRow(row: VerificationReportRow): PersistedVerificationRecord {
    return {
      id: row.id,
      prNumber: row.pr_number,
      workspaceId: row.workspace_id,
      headSha: row.head_sha,
      overallStatus: row.overall_status,
      report: JSON.parse(row.report_json) as VerificationReport,
      createdAt: row.created_at,
    };
  }
}
