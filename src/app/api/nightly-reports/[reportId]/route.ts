import { NextResponse } from "next/server";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { NightlyReportsRepository } from "@/db/repositories/nightly-reports";
import { errorToResponse, NotFoundError } from "@/lib/errors";
import { parsePositiveIntParam } from "@/lib/validation";

export const dynamic = "force-dynamic";

/** Full detail of one persisted nightly report, including its summary. */
export async function GET(
  _request: Request,
  context: { params: { reportId: string } }
): Promise<NextResponse> {
  try {
    const reportId = parsePositiveIntParam(context.params.reportId, "reportId");
    const config = loadConfig();
    const db = getDb(config.databasePath);
    const report = new NightlyReportsRepository(db).findById(reportId);
    if (!report) {
      throw new NotFoundError(`Nightly report ${reportId} was not found`);
    }
    return NextResponse.json({ report });
  } catch (error) {
    return errorToResponse(error);
  }
}