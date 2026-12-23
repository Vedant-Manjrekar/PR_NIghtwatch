import { NextRequest, NextResponse } from "next/server";
import { runVerificationAgent } from "@/lib/agents/verification";
import { errorToResponse } from "@/lib/errors";
import {
  parseRequiredJsonBody,
  verificationRunBodySchema,
} from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseRequiredJsonBody(request, verificationRunBodySchema);
    const report = await runVerificationAgent({
      prNumber: body.prNumber,
      workspaceId: body.workspaceId,
    });

    return NextResponse.json(report, { status: 200 });
  } catch (error) {
    return errorToResponse(error);
  }
}
