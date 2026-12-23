import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  { params }: { params: { prNumber: string } }
) {
  const prNumber = Number(params.prNumber);

  // Step 1: Sync the PR from GitHub to fetch the latest head SHA and checks
  const syncResp = await fetch(`${request.nextUrl.origin}/api/prs/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });

  if (!syncResp.ok) {
    return NextResponse.json(
      { error: 'Unable to fetch latest checks', mayBeOutdated: true },
      { status: 502 }
    );
  }

  // Step 2: Fetch the checks for this PR
  const checksResp = await fetch(`${request.nextUrl.origin}/api/prs/${prNumber}/checks`);

  if (!checksResp.ok) {
    return NextResponse.json(
      { error: 'Unable to fetch latest checks', mayBeOutdated: true },
      { status: 502 }
    );
  }

  const checksData = await checksResp.json();

  return NextResponse.json({
    prNumber,
    headSha: checksData.headSha,
    overallStatus: checksData.overallStatus,
    total: checksData.total,
    passing: checksData.passing,
    failing: checksData.failing,
    running: checksData.running,
    pending: checksData.pending,
    checks: checksData.checks,
    lastRefreshedAt: checksData.lastRefreshedAt || new Date().toISOString(),
    allTerminal: checksData.allTerminal,
  });
}

export async function GET(
  request: NextRequest,
  { params }: { params: { prNumber: string } }
) {
  const prNumber = Number(params.prNumber);

  const checksResp = await fetch(`${request.nextUrl.origin}/api/prs/${prNumber}/checks`);

  if (!checksResp.ok) {
    return NextResponse.json(
      { error: 'Unable to fetch checks', mayBeOutdated: true },
      { status: 502 }
    );
  }

  return checksResp.json();
}
