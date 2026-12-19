import { NextRequest, NextResponse } from "next/server";
import { runPrMonitorAgent } from "@/lib/agents/pr-monitor";
import { errorToResponse } from "@/lib/errors";
import { parseOptionalJsonBody, prMonitorRunBodySchema } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseOptionalJsonBody(request, prMonitorRunBodySchema);
    const report = await runPrMonitorAgent({ prNumber: body.prNumber });

    return NextResponse.json(report, { status: 200 });
  } catch (error) {
    return errorToResponse(error);
  }
}
