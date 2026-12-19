import { NextRequest, NextResponse } from "next/server";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { errorToResponse, NotFoundError } from "@/lib/errors";
import { parseBooleanQueryParam, parsePositiveIntParam } from "@/lib/validation";
import { GitHubClient } from "@/services/github-client";
import { PullRequestService } from "@/services/pr-service";
import { WorkflowLogsService } from "@/services/workflow-logs-service";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: { prNumber: string } }
): Promise<NextResponse> {
  try {
    const prNumber = parsePositiveIntParam(context.params.prNumber, "prNumber");
    const searchParams = request.nextUrl.searchParams;
    const refresh = parseBooleanQueryParam(searchParams.get("refresh"), "refresh", false);
    const runIdParam = searchParams.get("runId");

    const config = loadConfig();
    const db = getDb(config.databasePath);
    const prService = new PullRequestService(db);
    const pr = prService.getPullRequestDetail(prNumber);

    const githubClient = new GitHubClient(config);
    const logsService = new WorkflowLogsService(db, githubClient, config);

    if (runIdParam !== null) {
      const runId = parsePositiveIntParam(runIdParam, "runId");
      const matchingRun = pr.workflowRuns.find((run) => run.githubRunId === runId);
      if (!matchingRun) {
        throw new NotFoundError(
          `Workflow run ${runId} is not associated with pull request #${prNumber}`
        );
      }
      const updatedRun = await logsService.getOrFetchLogsForRun(runId, { refresh });
      return NextResponse.json({
        prNumber,
        headSha: pr.headSha,
        workflowRuns: [updatedRun],
      });
    }

    const workflowRuns = await logsService.getOrFetchLogsForPr(prNumber, pr.headSha, { refresh });
    return NextResponse.json({
      prNumber,
      headSha: pr.headSha,
      workflowRuns,
    });
  } catch (error) {
    return errorToResponse(error);
  }
}
