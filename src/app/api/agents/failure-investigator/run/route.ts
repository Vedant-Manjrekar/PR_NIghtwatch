import { NextRequest, NextResponse } from "next/server";
import { runFailureInvestigatorAgent } from "@/lib/agents/failure-investigator";
import { errorToResponse } from "@/lib/errors";
import {
  failureInvestigatorRunBodySchema,
  parseRequiredJsonBody,
} from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseRequiredJsonBody(
      request,
      failureInvestigatorRunBodySchema
    );
    const report = await runFailureInvestigatorAgent({
      prNumber: body.prNumber,
    });

    return NextResponse.json(report, { status: 200 });
  } catch (error) {
    return errorToResponse(error);
  }
}
