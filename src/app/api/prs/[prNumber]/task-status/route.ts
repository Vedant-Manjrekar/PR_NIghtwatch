import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { errorToResponse } from "@/lib/errors";
import {
  parsePositiveIntParam,
  parseRequiredJsonBody,
  taskStatusUpdateSchema,
} from "@/lib/validation";
import { PullRequestService } from "@/services/pr-service";

export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  context: { params: { prNumber: string } }
): Promise<NextResponse> {
  try {
    const prNumber = parsePositiveIntParam(context.params.prNumber, "prNumber");
    const service = new PullRequestService(getDb());
    const taskStatuses = service.getTaskStatuses(prNumber);

    return NextResponse.json({
      prNumber,
      taskStatuses,
    });
  } catch (error) {
    return errorToResponse(error);
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: { prNumber: string } }
): Promise<NextResponse> {
  try {
    const prNumber = parsePositiveIntParam(context.params.prNumber, "prNumber");
    const body = await parseRequiredJsonBody(request, taskStatusUpdateSchema);

    const service = new PullRequestService(getDb());
    const taskStatus = service.updateTaskStatus({
      prNumber,
      taskType: body.taskType,
      status: body.status,
      summary: body.summary,
      errorMessage: body.errorMessage,
    });

    return NextResponse.json({ taskStatus });
  } catch (error) {
    return errorToResponse(error);
  }
}
