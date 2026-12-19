import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { errorToResponse } from "@/lib/errors";
import { parsePositiveIntParam } from "@/lib/validation";
import { PullRequestService } from "@/services/pr-service";

export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  context: { params: { prNumber: string } }
): Promise<NextResponse> {
  try {
    const prNumber = parsePositiveIntParam(context.params.prNumber, "prNumber");
    const service = new PullRequestService(getDb());
    const detail = service.getPullRequestDetail(prNumber);

    return NextResponse.json({ pullRequest: detail });
  } catch (error) {
    return errorToResponse(error);
  }
}
