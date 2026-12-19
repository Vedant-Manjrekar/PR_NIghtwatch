import { NextRequest, NextResponse } from "next/server";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { errorToResponse } from "@/lib/errors";
import { parseOptionalJsonBody, syncBodySchema } from "@/lib/validation";
import { GitHubClient } from "@/services/github-client";
import { SyncService } from "@/services/sync-service";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseOptionalJsonBody(request, syncBodySchema);
    const config = loadConfig();
    const db = getDb(config.databasePath);
    const githubClient = new GitHubClient(config);
    const syncService = new SyncService(db, githubClient, config);

    const result = await syncService.syncPullRequests({
      prNumber: body.prNumber,
      includeLogs: body.includeLogs,
    });

    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    return errorToResponse(error);
  }
}
