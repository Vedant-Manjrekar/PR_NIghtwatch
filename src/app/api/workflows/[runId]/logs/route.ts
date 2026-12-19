import { NextRequest, NextResponse } from "next/server";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { errorToResponse } from "@/lib/errors";
import { parseBooleanQueryParam, parsePositiveIntParam } from "@/lib/validation";
import { GitHubClient } from "@/services/github-client";
import { WorkflowLogsService } from "@/services/workflow-logs-service";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: { runId: string } }
): Promise<NextResponse> {
  try {
    const runId = parsePositiveIntParam(context.params.runId, "runId");
    const refresh = parseBooleanQueryParam(
      request.nextUrl.searchParams.get("refresh"),
      "refresh",
      false
    );

    const config = loadConfig();
    const db = getDb(config.databasePath);
    const githubClient = new GitHubClient(config);
    const logsService = new WorkflowLogsService(db, githubClient, config);

    const workflowRun = await logsService.getOrFetchLogsForRun(runId, { refresh });

    return NextResponse.json({ workflowRun });
  } catch (error) {
    return errorToResponse(error);
  }
}
