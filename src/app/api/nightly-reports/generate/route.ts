import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { errorToResponse, ValidationError } from "@/lib/errors";
import { parseOptionalJsonBody } from "@/lib/validation";
import {
  ensureRecentReports,
  generateNightlyReport,
} from "@/lib/reports/nightly-report";
import {
  isReportDate,
  mostRecentCompletedReportDate,
  resolveReportTimezone,
} from "@/lib/reports/time";

export const dynamic = "force-dynamic";

const bodySchema = z
  .object({
    /** YYYY-MM-DD reporting day in the configured timezone. Defaults to the
     *  most recent completed day. */
    date: z.string().trim().optional(),
    /** When true, backfills every missing completed day in the lookback
     *  window instead of a single date. */
    backfill: z.boolean().optional(),
  })
  .strict();

/**
 * Manual nightly report generation. Uses the exact same idempotent service
 * the runner uses — a date that already has a report is returned unchanged
 * (created: false), so this can never duplicate or overwrite a report.
 * Generates from persisted records only; never approves, pushes, or merges.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseOptionalJsonBody(request, bodySchema);
    const config = loadConfig();
    const db = getDb(config.databasePath);
    const timezone = resolveReportTimezone(config.reportTimezone);
    const nowIso = new Date().toISOString();

    if (body.backfill) {
      const result = ensureRecentReports({
        db,
        nowIso,
        source: "manual",
        lookbackDays: config.reportLookbackDays,
        config,
      });
      return NextResponse.json({
        timezone: result.timezone,
        createdDates: result.createdDates,
        errors: result.errors,
      });
    }

    const reportDate = body.date ?? mostRecentCompletedReportDate(Date.now(), timezone);
    if (!isReportDate(reportDate)) {
      throw new ValidationError(
        `Invalid date: "${reportDate}". Expected YYYY-MM-DD in the reporting timezone.`
      );
    }
    const latestAllowed = mostRecentCompletedReportDate(Date.now(), timezone);
    if (reportDate > latestAllowed) {
      throw new ValidationError(
        `Report date ${reportDate} has not completed yet in ${timezone}; latest reportable date is ${latestAllowed}.`
      );
    }

    const { created, record } = generateNightlyReport({
      db,
      reportDate,
      timezone,
      nowIso,
      source: "manual",
      config,
    });

    return NextResponse.json({ created, report: record }, { status: 200 });
  } catch (error) {
    return errorToResponse(error);
  }
}