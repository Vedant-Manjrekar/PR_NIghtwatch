export function formatReportDate(reportDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) return reportDate;
  const date = new Date(`${reportDate}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return reportDate;
  return date.toLocaleDateString("en-US", {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export function formatTimestamp(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
}

export function shortSha(sha: string | null | undefined): string {
  if (!sha) return "—";
  return sha.length > 12 ? `${sha.slice(0, 7)}…${sha.slice(-4)}` : sha;
}

export function statusTone(
  status: string | null | undefined
): "success" | "danger" | "warning" | "neutral" {
  const normalized = (status ?? "").toLowerCase();
  if (
    normalized === "passed" ||
    normalized === "pushed" ||
    normalized === "approved" ||
    normalized === "success" ||
    normalized === "succeeded"
  ) {
    return "success";
  }
  if (
    normalized === "failed" ||
    normalized === "failure" ||
    normalized === "rejected" ||
    normalized === "error" ||
    normalized === "exhausted"
  ) {
    return "danger";
  }
  if (
    normalized === "pending" ||
    normalized === "inconclusive" ||
    normalized === "waiting_approval" ||
    normalized === "interrupted" ||
    normalized === "stale"
  ) {
    return "warning";
  }
  return "neutral";
}
