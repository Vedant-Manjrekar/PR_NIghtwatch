import { NextResponse } from "next/server";
import { loadConfig } from "@/config/env";
import { errorToResponse } from "@/lib/errors";

export const dynamic = "force-dynamic";

/**
 * Server-side proxy for the supervised runner's in-process health endpoint
 * (default http://127.0.0.1:3117/health). The browser never talks to the
 * runner directly; when the runner is not running this returns
 * `{ available: false }` instead of an error so the UI can degrade gracefully.
 */
export async function GET(): Promise<NextResponse> {
  try {
    const config = loadConfig();
    if (!config.runnerHealthEnabled) {
      return NextResponse.json({
        available: false,
        reason: "Runner health endpoint is disabled (RUNNER_HEALTH_ENABLED=false).",
      });
    }
    const url = `http://${config.runnerHealthHost}:${config.runnerHealthPort}/health`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) {
        return NextResponse.json({
          available: false,
          reason: `Runner health endpoint returned HTTP ${response.status}.`,
        });
      }
      const snapshot = await response.json();
      return NextResponse.json({ available: true, snapshot });
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    return NextResponse.json({
      available: false,
      reason:
        error instanceof Error && error.name === "AbortError"
          ? "Runner health endpoint timed out."
          : "Runner is not reachable. Start it with `npm run runner`.",
    });
  }
}