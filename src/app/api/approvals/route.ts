import { NextRequest, NextResponse } from "next/server";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import {
  getPendingApprovalsWithEvidence,
  getRecentApprovalDecisions,
} from "@/lib/dashboard/data";
import { errorToResponse } from "@/lib/errors";
import { createRemoteHeadReader } from "@/lib/recovery/remote-head";
import { approvalDecisionBodySchema, parseRequiredJsonBody } from "@/lib/validation";
import { resumePrNightwatchWorkflow } from "../../../../omega/run";

export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    const pending = await getPendingApprovalsWithEvidence();
    const recentDecisions = getRecentApprovalDecisions(25);
    return NextResponse.json({ pending, recentDecisions }, { status: 200 });
  } catch (error) {
    return errorToResponse(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseRequiredJsonBody(request, approvalDecisionBodySchema);
    const config = loadConfig();
    const db = getDb(config.databasePath);
    const remoteHeadReader = createRemoteHeadReader(config);
    const result = await resumePrNightwatchWorkflow({
      runId: body.runId,
      approved: body.decision === "approved",
      reason: body.reason || undefined,
      approvedBy: "dashboard-operator",
      db,
      remoteHeadReader,
    });
    return NextResponse.json(
      {
        runId: result.runId,
        status: result.status,
        decision: body.decision,
      },
      { status: 200 }
    );
  } catch (error) {
    return errorToResponse(error);
  }
}
