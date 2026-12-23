import type {
  CiCheckKind,
  CiCheckRecord,
  CiSummary,
  NormalizedCiStatus,
} from "@/types/domain";

const SONARQUBE_APP_SLUGS = new Set(["sonarqubecloud", "sonarcloud"]);
const SONARQUBE_APP_NAMES = new Set(["sonarqubecloud", "sonarcloud"]);
const SONARQUBE_CHECK_NAMES = new Set([
  "sonarcloud code analysis",
  "sonarqube quality gate",
]);

export function isSonarQubeCheck(check: {
  name?: string | null;
  appName?: string | null;
  appSlug?: string | null;
}): boolean {
  const appSlug = (check.appSlug ?? "").trim().toLowerCase();
  if (appSlug && SONARQUBE_APP_SLUGS.has(appSlug)) {
    return true;
  }

  const appName = (check.appName ?? "").trim().toLowerCase();
  if (appName && SONARQUBE_APP_NAMES.has(appName)) {
    return true;
  }

  const name = (check.name ?? "").trim().toLowerCase();
  return Boolean(name && SONARQUBE_CHECK_NAMES.has(name));
}

export function classifyCheckKind(check: {
  name?: string | null;
  appName?: string | null;
  appSlug?: string | null;
}): CiCheckKind {
  return isSonarQubeCheck(check) ? "sonarqube" : "ci";
}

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

export interface DetailedCiCheckRef {
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
}

export type DetailedCiOverallStatus =
  | "passing"
  | "failing"
  | "pending"
  | "cancelled"
  | "skipped"
  | "unavailable";

export interface DetailedCiSummary {
  overallStatus: DetailedCiOverallStatus;
  total: number;
  passing: number;
  failing: number;
  pending: number;
  cancelled: number;
  skipped: number;
  neutral: number;
  failingChecks: DetailedCiCheckRef[];
  pendingChecks: DetailedCiCheckRef[];
  cancelledChecks: DetailedCiCheckRef[];
  skippedChecks: DetailedCiCheckRef[];
  passingChecks: DetailedCiCheckRef[];
}

export function summarizeDetailedCiChecks(
  checks: readonly Pick<
    CiCheckRecord,
    "name" | "status" | "conclusion" | "normalizedStatus" | "detailsUrl"
  >[]
): DetailedCiSummary {
  const summary: DetailedCiSummary = {
    overallStatus: "unavailable",
    total: checks.length,
    passing: 0,
    failing: 0,
    pending: 0,
    cancelled: 0,
    skipped: 0,
    neutral: 0,
    failingChecks: [],
    pendingChecks: [],
    cancelledChecks: [],
    skippedChecks: [],
    passingChecks: [],
  };

  for (const check of checks) {
    const ref: DetailedCiCheckRef = {
      name: check.name,
      status: check.status,
      conclusion: check.conclusion ?? null,
      detailsUrl: check.detailsUrl ?? null,
    };
    const conclusion = (check.conclusion ?? "").toLowerCase();

    if (check.normalizedStatus === "failing") {
      summary.failing += 1;
      summary.failingChecks.push(ref);
    } else if (check.normalizedStatus === "pending") {
      summary.pending += 1;
      summary.pendingChecks.push(ref);
    } else if (check.normalizedStatus === "passing") {
      summary.passing += 1;
      summary.passingChecks.push(ref);
    } else if (conclusion === "cancelled") {
      summary.cancelled += 1;
      summary.cancelledChecks.push(ref);
    } else if (conclusion === "skipped") {
      summary.skipped += 1;
      summary.skippedChecks.push(ref);
    } else {
      summary.neutral += 1;
    }
  }

  if (summary.total === 0) {
    summary.overallStatus = "unavailable";
  } else if (summary.failing > 0) {
    summary.overallStatus = "failing";
  } else if (summary.pending > 0) {
    summary.overallStatus = "pending";
  } else if (summary.passing > 0) {
    summary.overallStatus = "passing";
  } else if (summary.cancelled > 0) {
    summary.overallStatus = "cancelled";
  } else if (summary.skipped > 0) {
    summary.overallStatus = "skipped";
  } else {
    summary.overallStatus = "unavailable";
  }

  return summary;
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
