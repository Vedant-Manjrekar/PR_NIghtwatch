import { NextRequest, NextResponse } from "next/server";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { errorToResponse } from "@/lib/errors";
import { parseBooleanQueryParam, parsePositiveIntParam } from "@/lib/validation";
import { GitHubClient } from "@/services/github-client";
import { PullRequestService } from "@/services/pr-service";
import { SyncService } from "@/services/sync-service";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: { prNumber: string } }
): Promise<NextResponse> {
  try {
    const prNumber = parsePositiveIntParam(context.params.prNumber, "prNumber");
    const refresh = parseBooleanQueryParam(
      request.nextUrl.searchParams.get("refresh"),
      "refresh",
      false
    );

    const config = loadConfig();
    const db = getDb(config.databasePath);

    if (refresh) {
      const githubClient = new GitHubClient(config);
      const syncService = new SyncService(db, githubClient, config);
      await syncService.syncPullRequests({ prNumber });
    }

    const prService = new PullRequestService(db);
    const result = prService.getChecksForPullRequest(prNumber);

    return NextResponse.json(result);
  } catch (error) {
    return errorToResponse(error);
  }
}
