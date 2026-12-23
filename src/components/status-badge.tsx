type BadgeVariant = "success" | "danger" | "warning" | "info" | "neutral" | "accent";

const STATUS_VARIANTS: Record<string, BadgeVariant> = {
  // success
  passing: "success",
  succeeded: "success",
  completed: "success",
  pushed: "success",
  fix_pushed: "success",
  passed: "success",
  approved: "success",
  ok: "success",
  granted: "success",
  running_runner: "success",
  // danger
  failing: "danger",
  failed: "danger",
  push_failed: "danger",
  workflow_failed: "danger",
  rejected: "danger",
  error: "danger",
  exhausted: "danger",
  // warning
  waiting_approval: "warning",
  awaiting_approval: "warning",
  pending: "warning",
  in_progress: "warning",
  queued: "warning",
  inconclusive: "warning",
  stale: "warning",
  interrupted: "warning",
  missing: "warning",
  hypothesis: "warning",
  manual_review: "warning",
  blocked: "warning",
  // info
  running: "info",
  pushing: "info",
  resumed: "info",
  // neutral
  neutral: "neutral",
  skipped: "neutral",
  none: "neutral",
  cancelled: "neutral",
  stopped: "neutral",
  not_fetched: "neutral",
  abandoned: "neutral",
  unknown: "neutral",
  unavailable: "neutral",
  open: "accent",
};

const LABEL_OVERRIDES: Record<string, string> = {
  waiting_approval: "Waiting for approval",
  awaiting_approval: "Awaiting approval",
  fix_pushed: "Fix pushed",
  push_failed: "Push failed",
  workflow_failed: "Workflow failed",
  in_progress: "In progress",
  not_fetched: "Logs not fetched",
  manual_review: "Manual review",
  stopped_at_approval: "Stopped at approval",
  stopped_no_findings: "Stopped: no findings",
  stopped_no_workspace: "Stopped: no workspace",
  blocked_quality_gate: "Blocked: quality gate",
  blocked_verification: "Blocked: verification",
};

export function statusVariant(status: string | null | undefined): BadgeVariant {
  if (!status) return "neutral";
  return STATUS_VARIANTS[status] ?? "neutral";
}

export function statusLabel(status: string | null | undefined): string {
  if (!status) return "Unknown";
  if (LABEL_OVERRIDES[status]) return LABEL_OVERRIDES[status];
  return status
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function StatusBadge({
  status,
  label,
  dot = true,
}: {
  status: string | null | undefined;
  label?: string;
  dot?: boolean;
}) {
  const variant = statusVariant(status);
  return (
    <span className={`badge ${variant}`}>
      {dot ? <span className="badge-dot" /> : null}
      {label ?? statusLabel(status)}
    </span>
  );
}