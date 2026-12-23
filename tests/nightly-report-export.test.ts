import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, createDatabase } from "@/db/client";
import { generateNightlyReport } from "@/lib/reports/nightly-report";
import {
  exportPublicReports,
  sanitizeText,
  type PublicReportsIndex,
  type SanitizedNightlyReport,
} from "@/lib/reports/export";

let tempDir: string;
let db: Database.Database;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-nightwatch-export-"));
  db = createDatabase(path.join(tempDir, "test.db"));
});

afterEach(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("sanitizeText", () => {
  it("redacts tokens, credentials, and local paths while preserving error text", () => {
    const raw =
      "Push failed for https://x-access-token:ghp_1234567890abcdef@github.com/o/r.git " +
      "using Bearer secret_bearer_token_99 and /Users/alice/projects/repo/file.ts (sqp_abcdef123456)";
    const cleaned = sanitizeText(raw);
    expect(cleaned).not.toContain("ghp_1234567890abcdef");
    expect(cleaned).not.toContain("secret_bearer_token_99");
    expect(cleaned).not.toContain("/Users/alice/projects/repo/file.ts");
    expect(cleaned).not.toContain("sqp_abcdef123456");
    expect(cleaned).toContain("Push failed for");
    expect(cleaned).toContain("[REDACTED_PATH]");
  });
});

describe("exportPublicReports", () => {
  it("handles empty database cleanly without fabricating data", () => {
    const outDir = path.join(tempDir, "out");
    const result = exportPublicReports({
      db,
      outputDir: outDir,
      nowIso: "2026-12-24T00:00:00.000Z",
    });

    expect(result.count).toBe(0);
    expect(result.latestReportId).toBeNull();
    expect(result.latestReportDate).toBeNull();

    const index = JSON.parse(
      fs.readFileSync(path.join(outDir, "index.json"), "utf8")
    ) as PublicReportsIndex;
    expect(index.reports).toEqual([]);
    expect(index.latestReportId).toBeNull();

    const latest = JSON.parse(
      fs.readFileSync(path.join(outDir, "latest.json"), "utf8")
    );
    expect(latest).toBeNull();
  });

  it("exports latest and historical reports with period-scoped SonarQube checks and sanitized errors", () => {
    db.prepare(
      `INSERT INTO pull_requests (
         github_pr_id, pr_number, owner, repo, title, author,
         head_branch, base_branch, head_sha, url, state,
         created_at, updated_at, synced_at
       ) VALUES (101, 6, 'owner', 'repo', 'Fix bug', 'dev',
                 'fix/6', 'main', 'sha6', 'https://github.com/owner/repo/pull/6', 'open',
                 '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`
    ).run();

    db.prepare(
      `INSERT INTO runner_jobs (
         job_key, job_type, pr_number, head_sha, status, attempts, max_attempts,
         available_at, last_error, created_at, updated_at
       ) VALUES ('job-1', 'monitor', 6, 'sha6', 'failed', 2, 3,
                 '2026-12-21T10:00:00.000Z', 'Auth failed: ghp_secret1234567890 at /Users/bob/app',
                 '2026-12-21T10:00:00.000Z', '2026-12-21T10:05:00.000Z')`
    ).run();

    db.prepare(
      `INSERT INTO ci_checks (
         pr_number, github_check_id, head_sha, name, app_name, status, conclusion,
         normalized_status, details_url, started_at, completed_at, synced_at, app_slug, check_kind
       ) VALUES
       (6, 501, 'sha6', 'SonarCloud Code Analysis', 'SonarCloud', 'completed', 'success',
        'passing', 'https://sonarcloud.io/project/overview?id=test', '2026-12-21T11:00:00.000Z',
        '2026-12-21T11:02:00.000Z', '2026-12-21T11:03:00.000Z', 'sonarcloud', 'sonarqube'),
       (6, 502, 'sha6', 'SonarCloud Code Analysis', 'SonarCloud', 'completed', 'failure',
        'failing', 'https://sonarcloud.io/project/overview?id=test2', '2026-12-20T11:00:00.000Z',
        '2026-12-20T11:02:00.000Z', '2026-12-20T11:03:00.000Z', 'sonarcloud', 'sonarqube')`
    ).run();

    const r1 = generateNightlyReport({
      db,
      reportDate: "2026-12-20",
      timezone: "UTC",
      nowIso: "2026-12-21T01:00:00.000Z",
      source: "runner",
      config: { githubOwner: "owner", githubRepo: "repo" },
    });
    const r2 = generateNightlyReport({
      db,
      reportDate: "2026-12-21",
      timezone: "UTC",
      nowIso: "2026-12-22T01:00:00.000Z",
      source: "runner",
      config: { githubOwner: "owner", githubRepo: "repo" },
    });

    const outDir = path.join(tempDir, "public-data");
    fs.mkdirSync(path.join(outDir, "reports"), { recursive: true });
    fs.writeFileSync(path.join(outDir, "reports", "999.json"), "{}\n", "utf8");

    const result = exportPublicReports({
      db,
      outputDir: outDir,
      nowIso: "2026-12-22T02:00:00.000Z",
    });

    expect(result.count).toBe(2);
    expect(result.latestReportId).toBe(r2.record.id);
    expect(result.latestReportDate).toBe("2026-12-21");
    expect(fs.existsSync(path.join(outDir, "reports", "999.json"))).toBe(false);

    const latest = JSON.parse(
      fs.readFileSync(path.join(outDir, "latest.json"), "utf8")
    ) as SanitizedNightlyReport;
    expect(latest.reportDate).toBe("2026-12-21");
    expect(latest.qualityGate.totalChecks).toBe(1);
    expect(latest.qualityGate.passed).toBe(1);
    expect(latest.qualityGate.failed).toBe(0);
    expect(latest.summary.reliability.lastSystemError?.message).not.toContain(
      "ghp_secret1234567890"
    );
    expect(latest.summary.reliability.lastSystemError?.message).not.toContain(
      "/Users/bob/app"
    );

    const older = JSON.parse(
      fs.readFileSync(path.join(outDir, "reports", `${r1.record.id}.json`), "utf8")
    ) as SanitizedNightlyReport;
    expect(older.reportDate).toBe("2026-12-20");
    expect(older.qualityGate.totalChecks).toBe(1);
    expect(older.qualityGate.failed).toBe(1);
  });
});
