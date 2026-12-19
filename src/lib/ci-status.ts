import type { CiCheckRecord, CiSummary, NormalizedCiStatus } from "@/types/domain";

const FAILING_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "startup_failure",
  "action_required",
]);

const NEUTRAL_CONCLUSIONS = new Set([
  "neutral",
  "skipped",
  "stale",
  "cancelled",
]);

export function normalizeGitHubStatus(
  status: string | null | undefined,
  conclusion: string | null | undefined
): NormalizedCiStatus {
  const normalizedState = (status ?? "").toLowerCase();
  const normalizedConclusion = (conclusion ?? "").toLowerCase();

  if (normalizedState !== "completed") {
    return "pending";
  }

  if (normalizedConclusion === "success") {
    return "passing";
  }

  if (FAILING_CONCLUSIONS.has(normalizedConclusion)) {
    return "failing";
  }

  if (NEUTRAL_CONCLUSIONS.has(normalizedConclusion)) {
    return "neutral";
  }

  return normalizedConclusion ? "neutral" : "pending";
}

export function summarizeCiChecks(checks: Pick<CiCheckRecord, "normalizedStatus">[]): CiSummary {
  const summary: CiSummary = {
    overallStatus: "none",
    total: checks.length,
    passing: 0,
    failing: 0,
    pending: 0,
    neutral: 0,
  };

  for (const check of checks) {
    summary[check.normalizedStatus] += 1;
  }

  if (summary.total === 0) {
    summary.overallStatus = "none";
  } else if (summary.failing > 0) {
    summary.overallStatus = "failing";
  } else if (summary.pending > 0) {
    summary.overallStatus = "pending";
  } else if (summary.passing > 0) {
    summary.overallStatus = "passing";
  } else {
    summary.overallStatus = "neutral";
  }

  return summary;
}
