import fs from "node:fs";
import path from "node:path";
import { closeDb, getDb } from "@/db/client";
import { exportPublicReports } from "@/lib/reports/export";

function parseArgs(argv: string[]): {
  dbPath: string;
  outDir: string;
  limit: number;
} {
  let dbPath =
    process.env.DATABASE_PATH?.trim() ||
    path.resolve(process.cwd(), "data/pr_nightwatch.db");
  let outDir = path.resolve(process.cwd(), "public-reports/public/data");
  let limit = 90;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--db" && argv[i + 1]) {
      dbPath = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
    } else if (arg === "--out" && argv[i + 1]) {
      outDir = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
    } else if (arg === "--limit" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        limit = parsed;
      }
      i += 1;
    }
  }

  return { dbPath, outDir, limit };
}

function main(): void {
  const { dbPath, outDir, limit } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(dbPath)) {
    console.error(`SQLite database not found at ${dbPath}`);
    process.exitCode = 1;
    return;
  }

  const db = getDb(dbPath);
  try {
    const result = exportPublicReports({ db, outputDir: outDir, limit });
    console.log(
      `Exported ${result.count} nightly report(s) to ${result.outputDir}` +
        (result.latestReportDate
          ? ` (latest: ${result.latestReportDate}, id=${result.latestReportId})`
          : " (no reports found)")
    );
  } finally {
    closeDb();
  }
}

main();
