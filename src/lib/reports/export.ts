import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import {
  NightlyReportsRepository,
  type NightlyReportGenerationSource,
  type NightlyReportRecord,
  type NightlyReportSummary,
} from "@/db/repositories/nightly-reports";

export interface SanitizedQualityGateCheck {
  prNumber: number;
  name: string;
  status: string;
  conclusion: string | null;
  headSha: string;
  observedAt: string;
  detailsUrl: string | null;
}

export interface SanitizedQualityGateSummary {
  totalChecks: number;
  passed: number;
  failed: number;
  pending: number;
  other: number;
  checks: SanitizedQualityGateCheck[];
}

export interface SanitizedNightlyReport {
  id: number;
  reportDate: string;
  timezone: string;
  periodStart: string;
  periodEnd: string;
  generatedAt: string;
  generationSource: NightlyReportGenerationSource;
  exportedAt: string;
  repository: { owner: string; repo: string };
  summary: NightlyReportSummary;
  qualityGate: SanitizedQualityGateSummary;
}

export interface PublicReportIndexEntry {
  id: number;
  reportDate: string;
  timezone: string;
  periodStart: string;
  periodEnd: string;
  generatedAt: string;
  generationSource: NightlyReportGenerationSource;
  repository: { owner: string; repo: string };
  metrics: {
    prsMonitored: number;
    issuesDetected: number;
    fixesAttempted: number;
    fixesVerified: number;
    fixesPushed: number;
    pendingApprovals: number;
    workflowFailures: number;
    interruptedWorkflows: number;
    qualityGatePassed: number;
    qualityGateFailed: number;
    qualityGateTotal: number;
  };
}

export interface PublicReportsIndex {
  exportedAt: string;
  latestReportDate: string | null;
  latestReportId: number | null;
  reports: PublicReportIndexEntry[];
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(gh[pousr]_[A-Za-z0-9_]{10,})\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\b(github_pat_[A-Za-z0-9_]{10,})\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\b(sq[pua]_[A-Za-z0-9_]{10,})\b/g, "[REDACTED_SONAR_TOKEN]"],
  [/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_API_KEY]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/gi, "$1[REDACTED]"],
  [/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[REDACTED]@"],
  [/\b(x-access-token:)[^\s@]+/gi, "$1[REDACTED]"],
  [/(\/(?:Users|home|var|tmp|private)\/[^\s:'"`]+)/g, "[REDACTED_PATH]"],
];

export function sanitizeText(value: string | null | undefined): string | null {
  if (!value) return null;
  let result = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

function sanitizeUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeSummary(summary: NightlyReportSummary): NightlyReportSummary {
  return {
    ...summary,
    humanIntervention: {
      ...summary.humanIntervention,
      decisions: summary.humanIntervention.decisions.map((item) => ({
        ...item,
        reason: sanitizeText(item.reason),
        pushOutcome: item.pushOutcome
          ? {
              ...item.pushOutcome,
              errorMessage: sanitizeText(item.pushOutcome.errorMessage),
            }
          : null,
      })),
    },
    reliability: {
      ...summary.reliability,
      runnerAvailability: null,
      lastSystemError: summary.reliability.lastSystemError
        ? {
            ...summary.reliability.lastSystemError,
            message: sanitizeText(summary.reliability.lastSystemError.message) ?? "",
          }
        : null,
    },
    highlights: {
      ...summary.highlights,
      failedWorkflows: summary.highlights.failedWorkflows.map((item) => ({
        ...item,
        lastErrorMessage: sanitizeText(item.lastErrorMessage),
      })),
    },
  };
}

interface SonarCheckRow {
  pr_number: number;
  name: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  observed_at: string;
  details_url: string | null;
}

export function queryQualityGateForPeriod(
  db: Database.Database,
  periodStart: string,
  periodEnd: string
): SanitizedQualityGateSummary {
  const rows = db
    .prepare(
      `SELECT pr_number, name, status, conclusion, head_sha,
              COALESCE(completed_at, started_at, synced_at) AS observed_at,
              details_url
       FROM ci_checks
       WHERE (check_kind = 'sonarqube' OR lower(name) LIKE '%sonar%')
         AND COALESCE(completed_at, started_at, synced_at) >= @start
         AND COALESCE(completed_at, started_at, synced_at) < @end
       ORDER BY COALESCE(completed_at, started_at, synced_at) DESC, id DESC
       LIMIT 100`
    )
    .all({ start: periodStart, end: periodEnd }) as SonarCheckRow[];

  let passed = 0;
  let failed = 0;
  let pending = 0;
  let other = 0;

  const checks: SanitizedQualityGateCheck[] = rows.map((row) => {
    const status = row.status.toLowerCase();
    const conclusion = row.conclusion?.toLowerCase() ?? null;
    if (status !== "completed") {
      pending += 1;
    } else if (conclusion === "success") {
      passed += 1;
    } else if (
      conclusion === "failure" ||
      conclusion === "timed_out" ||
      conclusion === "action_required" ||
      conclusion === "cancelled"
    ) {
      failed += 1;
    } else {
      other += 1;
    }

    return {
      prNumber: row.pr_number,
      name: row.name,
      status: row.status,
      conclusion: row.conclusion,
      headSha: row.head_sha,
      observedAt: row.observed_at,
      detailsUrl: sanitizeUrl(row.details_url),
    };
  });

  return {
    totalChecks: checks.length,
    passed,
    failed,
    pending,
    other,
    checks,
  };
}

export function toSanitizedReport(
  db: Database.Database,
  record: NightlyReportRecord,
  exportedAt: string
): SanitizedNightlyReport {
  const summary = sanitizeSummary(record.summary);
  const qualityGate = queryQualityGateForPeriod(
    db,
    record.periodStart,
    record.periodEnd
  );

  return {
    id: record.id,
    reportDate: record.reportDate,
    timezone: record.timezone,
    periodStart: record.periodStart,
    periodEnd: record.periodEnd,
    generatedAt: record.generatedAt,
    generationSource: record.generationSource,
    exportedAt,
    repository: summary.repository,
    summary,
    qualityGate,
  };
}

export function toIndexEntry(
  report: SanitizedNightlyReport
): PublicReportIndexEntry {
  return {
    id: report.id,
    reportDate: report.reportDate,
    timezone: report.timezone,
    periodStart: report.periodStart,
    periodEnd: report.periodEnd,
    generatedAt: report.generatedAt,
    generationSource: report.generationSource,
    repository: report.repository,
    metrics: {
      prsMonitored: report.summary.activity.prsWithMonitoringActivity,
      issuesDetected: report.summary.activity.newFailuresDetected,
      fixesAttempted: report.summary.activity.fixesProposed,
      fixesVerified: report.summary.repairOutcomes.fixesVerified,
      fixesPushed: report.summary.repairOutcomes.fixesPushed,
      pendingApprovals: report.summary.repairOutcomes.fixesAwaitingApproval,
      workflowFailures: report.summary.repairOutcomes.failedWorkflows,
      interruptedWorkflows: report.summary.repairOutcomes.interruptedWorkflows,
      qualityGatePassed: report.qualityGate.passed,
      qualityGateFailed: report.qualityGate.failed,
      qualityGateTotal: report.qualityGate.totalChecks,
    },
  };
}

export interface ExportPublicReportsInput {
  db: Database.Database;
  outputDir: string;
  limit?: number;
  nowIso?: string;
}

export interface ExportPublicReportsResult {
  exportedAt: string;
  count: number;
  latestReportId: number | null;
  latestReportDate: string | null;
  outputDir: string;
}

/**
 * Exports persisted nightly reports as sanitized static JSON files for the
 * standalone public report viewer (latest.json, index.json, reports/<id>.json).
 * Read-only on SQLite; never mutates the database or exposes secrets.
 */
export function exportPublicReports(
  input: ExportPublicReportsInput
): ExportPublicReportsResult {
  const exportedAt = input.nowIso ?? new Date().toISOString();
  const limit = Math.min(Math.max(input.limit ?? 90, 1), 366);
  const repo = new NightlyReportsRepository(input.db);
  const records = repo.list({ limit });

  const reportsDir = path.join(input.outputDir, "reports");
  fs.mkdirSync(reportsDir, { recursive: true });

  // Clean stale per-report JSON files so deleted/pruned reports do not linger.
  for (const entry of fs.readdirSync(reportsDir)) {
    if (entry.endsWith(".json")) {
      fs.unlinkSync(path.join(reportsDir, entry));
    }
  }

  const sanitizedReports = records.map((record) =>
    toSanitizedReport(input.db, record, exportedAt)
  );

  const latest = sanitizedReports[0] ?? null;
  const index: PublicReportsIndex = {
    exportedAt,
    latestReportDate: latest?.reportDate ?? null,
    latestReportId: latest?.id ?? null,
    reports: sanitizedReports.map(toIndexEntry),
  };

  fs.writeFileSync(
    path.join(input.outputDir, "index.json"),
    `${JSON.stringify(index, null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(input.outputDir, "latest.json"),
    `${JSON.stringify(latest, null, 2)}\n`,
    "utf8"
  );

  for (const report of sanitizedReports) {
    fs.writeFileSync(
      path.join(reportsDir, `${report.id}.json`),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8"
    );
  }

  return {
    exportedAt,
    count: sanitizedReports.length,
    latestReportId: latest?.id ?? null,
    latestReportDate: latest?.reportDate ?? null,
    outputDir: input.outputDir,
  };
}
