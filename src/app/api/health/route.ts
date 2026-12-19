import { NextResponse } from "next/server";
import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { errorToResponse } from "@/lib/errors";

export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    const config = loadConfig();
    const db = getDb(config.databasePath);
    const row = db.prepare("SELECT 1 as ok").get() as { ok: number };

    return NextResponse.json({
      status: row?.ok === 1 ? "ok" : "degraded",
      repository: `${config.githubOwner}/${config.githubRepo}`,
      githubTokenConfigured: Boolean(config.githubToken),
      databaseConnected: row?.ok === 1,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    return errorToResponse(error);
  }
}
