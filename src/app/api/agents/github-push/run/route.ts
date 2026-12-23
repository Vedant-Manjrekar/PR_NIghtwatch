import { NextRequest, NextResponse } from "next/server";
import { runGitHubPushAgent } from "@/lib/agents/github-push";
import { errorToResponse } from "@/lib/errors";
import { githubPushRunBodySchema, parseRequiredJsonBody } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseRequiredJsonBody(request, githubPushRunBodySchema);
    const report = await runGitHubPushAgent({
      prNumber: body.prNumber,
      workspaceId: body.workspaceId,
      omegaRunId: body.omegaRunId,
      approvalId: body.approvalId,
      commitMessage: body.commitMessage,
    });
    return NextResponse.json(report, { status: 200 });
  } catch (error) {
    return errorToResponse(error);
  }
}
