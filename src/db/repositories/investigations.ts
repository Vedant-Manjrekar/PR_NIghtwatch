import type Database from "better-sqlite3";
import type {
  FailureInvestigatorReport,
  InvestigationFinding,
} from "@/lib/agents/failure-investigator/types";

interface InvestigationReportRow {
  id: number;
  pr_number: number;
  head_sha: string;
  provider: string;
  ci_status: string;
  root_cause: string;
  suggested_fix_summary: string;
  findings_json: string;
  report_json: string;
  created_at: string;
}

export interface PersistedInvestigationRecord {
  id: number;
  prNumber: number;
  headSha: string;
  provider: string;
  ciStatus: string;
  rootCause: string;
  suggestedFixSummary: string;
  findings: InvestigationFinding[];
  report: FailureInvestigatorReport;
  createdAt: string;
}

export class InvestigationsRepository {
  constructor(private readonly db: Database.Database) {}

  saveReport(
    report: FailureInvestigatorReport,
    headSha: string
  ): PersistedInvestigationRecord {
    const findingsJson = JSON.stringify(report.investigation.findings);
    const reportJson = JSON.stringify(report);

    const result = this.db
      .prepare(
        `INSERT INTO investigation_reports (
          pr_number, head_sha, provider, ci_status, root_cause,
          suggested_fix_summary, findings_json, report_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        report.prNumber,
        headSha,
        report.provider,
        report.investigation.ciStatus,
        report.investigation.rootCause,
        report.investigation.suggestedFixSummary,
        findingsJson,
        reportJson,
        report.timestamp
      );

    return {
      id: Number(result.lastInsertRowid),
      prNumber: report.prNumber,
      headSha,
      provider: report.provider,
      ciStatus: report.investigation.ciStatus,
      rootCause: report.investigation.rootCause,
      suggestedFixSummary: report.investigation.suggestedFixSummary,
      findings: report.investigation.findings,
      report,
      createdAt: report.timestamp,
    };
  }

  findLatestByPrNumber(prNumber: number): PersistedInvestigationRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM investigation_reports
         WHERE pr_number = ?
         ORDER BY id DESC
         LIMIT 1`
      )
      .get(prNumber) as InvestigationReportRow | undefined;

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      prNumber: row.pr_number,
      headSha: row.head_sha,
      provider: row.provider,
      ciStatus: row.ci_status,
      rootCause: row.root_cause,
      suggestedFixSummary: row.suggested_fix_summary,
      findings: JSON.parse(row.findings_json) as InvestigationFinding[],
      report: JSON.parse(row.report_json) as FailureInvestigatorReport,
      createdAt: row.created_at,
    };
  }
}
