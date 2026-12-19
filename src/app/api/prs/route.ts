import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { errorToResponse } from "@/lib/errors";
import { listPrsQuerySchema, parseSchema } from "@/lib/validation";
import { PullRequestService } from "@/services/pr-service";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const params = request.nextUrl.searchParams;
    const query = parseSchema(listPrsQuerySchema, {
      state: params.get("state") ?? undefined,
      ciStatus: params.get("ciStatus") ?? undefined,
      taskStatus: params.get("taskStatus") ?? undefined,
      limit: params.get("limit") ?? undefined,
      offset: params.get("offset") ?? undefined,
    });

    const service = new PullRequestService(getDb());
    const pullRequests = service.listPullRequests(query);

    return NextResponse.json({
      count: pullRequests.length,
      filter: query,
      pullRequests,
    });
  } catch (error) {
    return errorToResponse(error);
  }
}
