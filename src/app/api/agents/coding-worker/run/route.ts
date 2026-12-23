import { NextRequest, NextResponse } from "next/server";
import { runCodingWorkerAgent } from "@/lib/agents/coding-worker";
import { errorToResponse } from "@/lib/errors";
import {
  codingWorkerRunBodySchema,
  parseRequiredJsonBody,
} from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseRequiredJsonBody(request, codingWorkerRunBodySchema);
    const report = await runCodingWorkerAgent({
      prNumber: body.prNumber,
      findingIndex: body.findingIndex,
    });

    return NextResponse.json(report, { status: 200 });
  } catch (error) {
    return errorToResponse(error);
  }
}
