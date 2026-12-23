import { NextRequest, NextResponse } from "next/server";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { errorToResponse } from "@/lib/errors";
import { parseOptionalJsonBody, qualityGateRunBodySchema } from "@/lib/validation";
import { GitHubClient } from "@/services/github-client";
import { PullRequestService } from "@/services/pr-service";
import { SyncService } from "@/services/sync-service";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseOptionalJsonBody(request, qualityGateRunBodySchema);
    const config = loadConfig();
    const db = getDb(config.databasePath);

    if (body.refresh) {
      const githubClient = new GitHubClient(config);
      const syncService = new SyncService(db, githubClient, config);
      await syncService.syncPullRequests({ prNumber: body.prNumber });
    }

    const prService = new PullRequestService(db);
    const evaluation = prService.evaluateQualityGate(
      body.prNumber,
      body.expectedHeadSha
    );

    return NextResponse.json(
      {
        agent: "sonarqube-gate",
        status: "completed",
        gateStatus: evaluation.status,
        passed: evaluation.passed,
        reason: evaluation.reason,
        prNumber: evaluation.prNumber,
        headSha: evaluation.headSha,
        checkName: evaluation.checkName,
        appName: evaluation.appName,
        appSlug: evaluation.appSlug,
        checkStatus: evaluation.checkStatus,
        conclusion: evaluation.conclusion,
        detailsUrl: evaluation.detailsUrl,
        timestamp: new Date().toISOString(),
      },
      { status: 200 }
    );
  } catch (error) {
    return errorToResponse(error);
  }
}
