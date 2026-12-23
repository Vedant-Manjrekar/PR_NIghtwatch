import { formatTimestamp } from "@/lib/dashboard/format";
import type { NightlyReportRecord } from "@/db/repositories/nightly-reports";

/** Presentation helpers for the human-readable nightly briefing.
 *  Every value is derived from the persisted report record; nothing is
 *  estimated or inferred from unrelated live state. */

export interface AttentionLink {
  href: string;
  label: string;
}

export interface AttentionItem {
  id: string;
  tone: "warning" | "danger";
  category: string;
  title: string;
  detail: string;
  links: AttentionLink[];
}

export interface SummaryCard {
  key: "pushed" | "verified" | "review" | "failures";
  label: string;
  value: number | null;
  description: string;
  tone: "success" | "warning" | "danger" | null;
}

export interface WorkCompletedMetric {
  key: string;
  label: string;
  value: number;
  description: string;
}

export interface WorkflowReference {
  omegaRunId: string;
  contexts: string[];
  workspaceId: string | null;
  commitSha: string | null;
  approvalRecordId: number | null;
}

export interface ReportBriefing {
  reportDateLabel: string;
  cards: SummaryCard[];
  attention: AttentionItem[];
  workCompleted: WorkCompletedMetric[];
  technical: {
    periodStart: string | null;
    periodEnd: string | null;
    timezone: string | null;
    generatedAt: string | null;
    generationSource: string | null;
    reportId: number;
    summaryVersion: number | null;
    approvalsGranted: number;
    approvalsRejected: number;
    reconciliation: string[];
    workflowReferences: WorkflowReference[];
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optionalNumber(value: unknown, key: string): number | null {
  const raw = record(value)[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function numberOrZero(value: unknown, key: string): number {
  return optionalNumber(value, key) ?? 0;
}

function text(value: unknown, key: string): string | null {
  const raw = record(value)[key];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function items(value: unknown, key: string): Record<string, unknown>[] {
  const raw = record(value)[key];
  return Array.isArray(raw) ? raw.map(record) : [];
}

function prNumber(value: unknown, key = "prNumber"): number | null {
  const raw = record(value)[key];
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : null;
}

function prLink(pr: number | null): AttentionLink | null {
  return pr === null ? null : { href: `/pull-requests/${pr}`, label: `PR #${pr}` };
}

function workflowLink(omegaRunId: string | null): AttentionLink | null {
  return omegaRunId === null
    ? null
    : { href: `/workflows/${encodeURIComponent(omegaRunId)}`, label: "Workflow" };
}

function linksFor(
  pr: number | null,
  omegaRunId: string | null,
  primary: AttentionLink
): AttentionLink[] {
  const links = [primary];
  const prLinkItem = prLink(pr);
  const runLink = workflowLink(omegaRunId);
  if (prLinkItem) links.push(prLinkItem);
  if (runLink) links.push(runLink);
  return links;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Formats a YYYY-MM-DD report date without converting it to another timezone. */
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

function summaryCards(repair: Record<string, unknown>): SummaryCard[] {
  return [
    {
      key: "pushed",
      label: "Fixes pushed",
      value: optionalNumber(repair, "fixesPushed"),
      description: "Fixes that reached GitHub.",
      tone: "success",
    },
    {
      key: "verified",
      label: "Fixes verified",
      value: optionalNumber(repair, "fixesVerified"),
      description: "Fixes that passed workspace checks.",
      tone: "success",
    },
    {
      key: "review",
      label: "Needs your review",
      value: optionalNumber(repair, "fixesAwaitingApproval"),
      description: "Fixes waiting for your approval.",
      tone: "warning",
    },
    {
      key: "failures",
      label: "Workflow failures",
      value: optionalNumber(repair, "failedWorkflows"),
      description: "Executions that ended in failure.",
      tone: "danger",
    },
  ];
}

function approvalItems(
  pendingNow: Record<string, unknown>[],
  awaitingCount: number
): AttentionItem[] {
  const items: AttentionItem[] = pendingNow.map((item, index) => {
    const pr = prNumber(item);
    const runId = text(item, "omegaRunId");
    const since = text(item, "waitingSince");
    return {
      id: `approval-${runId ?? index}`,
      tone: "warning",
      category: "Approval needed",
      title: pr !== null
        ? `A fix for PR #${pr} is waiting for approval`
        : "A fix is waiting for approval",
      detail: since
        ? `Tirion prepared a fix and paused before pushing it. Review the proposed change and approve or reject it. Waiting since ${formatTimestamp(since)} (at report generation).`
        : "Tirion prepared a fix and paused before pushing it. Review the proposed change in Approvals and approve or reject it.",
      links: linksFor(pr, runId, { href: "/approvals", label: "Review approval" }),
    };
  });

  const overflow = awaitingCount - pendingNow.length;
  if (overflow > 0) {
    items.push({
      id: "approval-overflow",
      tone: "warning",
      category: "Approval needed",
      title: `${plural(overflow, "more fix", "more fixes")} waiting for approval`,
      detail: "Open the approvals page to review the remaining queue.",
      links: [{ href: "/approvals", label: "Review approvals" }],
    });
  }
  return items;
}

function failedWorkflowItems(failed: Record<string, unknown>[]): AttentionItem[] {
  return failed.map((item, index) => {
    const pr = prNumber(item);
    const runId = text(item, "omegaRunId");
    const error = text(item, "lastErrorMessage") ?? text(item, "lastErrorCode");
    return {
      id: `failed-workflow-${runId ?? index}`,
      tone: "danger",
      category: "Workflow failed",
      title: pr !== null ? `A workflow for PR #${pr} failed` : "A workflow failed",
      detail: error
        ? `${error} Inspect the workflow run, then retry or investigate the failure.`
        : "The run ended with an error. Inspect the workflow run, then retry or investigate the failure.",
      links: linksFor(pr, runId, {
        href: runId ? `/workflows/${encodeURIComponent(runId)}` : "/workflows",
        label: "Inspect workflow",
      }),
    };
  });
}

function verificationItems(failed: Record<string, unknown>[]): AttentionItem[] {
  return failed.map((item, index) => {
    const pr = prNumber(item);
    const inconclusive = text(item, "overallStatus") === "inconclusive";
    return {
      id: `verification-${pr ?? "none"}-${text(item, "createdAt") ?? index}`,
      tone: "warning",
      category: "Fix did not complete",
      title: pr !== null
        ? inconclusive
          ? `Verification was inconclusive for PR #${pr}`
          : `A fix for PR #${pr} did not pass verification`
        : inconclusive
          ? "A fix verification was inconclusive"
          : "A fix did not pass verification",
      detail: inconclusive
        ? "Workspace checks could not be completed reliably, so nothing was pushed. Inspect the run and decide whether to try again."
        : "Checks failed on the proposed fix, so nothing was pushed. Review the failing checks and decide whether to adjust the fix.",
      links: prLink(pr) ? [prLink(pr)!] : [],
    };
  });
}

function decisionItems(decisions: Record<string, unknown>[]): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const [index, item] of decisions.entries()) {
    const decision = text(item, "decision");
    const pr = prNumber(item);
    const runId = text(item, "omegaRunId");
    const recordId = optionalNumber(item, "approvalRecordId") ?? index;
    const push = record(item.pushOutcome);
    const pushStatus = text(push, "status");
    const reason = text(item, "reason");
    const pushError = text(push, "errorMessage");

    if (decision === "rejected" && (!pushStatus || pushStatus === "rejected")) {
      items.push({
        id: `decision-rejected-${recordId}`,
        tone: "warning",
        category: "Fix needs a decision",
        title: pr !== null
          ? `A proposed fix for PR #${pr} was rejected`
          : "A proposed fix was rejected",
        detail: reason
          ? `${reason} Nothing was pushed. Decide whether to request another fix or handle it manually.`
          : "The proposed fix was rejected in review and nothing was pushed. Decide whether to request another fix or handle it manually.",
        links: linksFor(pr, runId, {
          href: "/approvals",
          label: "Approvals",
        }),
      });
    } else if (decision === "approved" && pushStatus !== "pushed") {
      items.push({
        id: `decision-unpushed-${recordId}`,
        tone: "warning",
        category: "Push did not complete",
        title: pr !== null
          ? `Approved fix for PR #${pr} was not pushed`
          : "An approved fix was not pushed",
        detail: pushError
          ? `${pushError} Approval does not push a fix by itself — inspect the workflow and retry the push if needed.`
          : pushStatus === "rejected"
            ? "The push was rejected after approval. Inspect the workflow and decide what to do next."
            : "There is no successful push record for this approved fix. Inspect the workflow before assuming it shipped.",
        links: linksFor(pr, runId, {
          href: runId ? `/workflows/${encodeURIComponent(runId)}` : "/workflows",
          label: "Inspect workflow",
        }),
      });
    }
  }
  return items;
}

function aggregateItems(
  repair: Record<string, unknown>,
  reliability: Record<string, unknown>,
  decisions: Record<string, unknown>[]
): AttentionItem[] {
  const items: AttentionItem[] = [];
  const failedPushDetails = decisions.filter(
    (item) => text(record(item.pushOutcome), "status") === "failed"
  ).length;
  const unaccountedPushes = Math.max(
    0,
    numberOrZero(repair, "pushesFailed") - failedPushDetails
  );
  if (unaccountedPushes > 0) {
    items.push({
      id: "pushes-failed",
      tone: "danger",
      category: "Push did not complete",
      title: `${plural(unaccountedPushes, "push")} failed`,
      detail: "Fixes could not be pushed to GitHub. Inspect the workflow runs and retry if needed.",
      links: [{ href: "/workflows", label: "View workflows" }],
    });
  }

  const interrupted = numberOrZero(repair, "interruptedWorkflows");
  if (interrupted > 0) {
    items.push({
      id: "interrupted-workflows",
      tone: "warning",
      category: "Workflow interrupted",
      title: `${plural(interrupted, "workflow")} did not finish cleanly`,
      detail: "Recovery marked these runs as interrupted or stale. Check whether they need to be resumed.",
      links: [{ href: "/reliability", label: "Recovery events" }],
    });
  }

  const monitoringFailures = numberOrZero(reliability, "monitoringRunFailures");
  const lastError = text(record(reliability.lastSystemError), "message");
  if (monitoringFailures > 0 || lastError !== null) {
    items.push({
      id: "system-error",
      tone: "danger",
      category: "Monitoring issue",
      title: monitoringFailures > 0
        ? `Monitoring failed ${plural(monitoringFailures, "time")}`
        : "The runner reported a system error",
      detail: lastError
        ? `${lastError} Check runner health to confirm PRs are still being watched.`
        : "Check runner health to confirm PRs are still being watched.",
      links: [{ href: "/reliability", label: "Runner health" }],
    });
  }
  return items;
}

function attentionItems(
  repair: Record<string, unknown>,
  human: Record<string, unknown>,
  reliability: Record<string, unknown>,
  highlights: Record<string, unknown>
): AttentionItem[] {
  const pending = items(human, "pendingNow");
  const awaiting = numberOrZero(repair, "fixesAwaitingApproval");

  return [
    ...approvalItems(pending, awaiting),
    ...failedWorkflowItems(items(highlights, "failedWorkflows")),
    ...verificationItems(items(highlights, "failedVerifications")),
    ...decisionItems(items(human, "decisions")),
    ...aggregateItems(repair, reliability, items(human, "decisions")),
  ];
}

function workCompletedMetrics(
  activity: Record<string, unknown>,
  repair: Record<string, unknown>
): WorkCompletedMetric[] {
  const definitions: Array<{
    key: string;
    label: string;
    description: string;
    value: number | null;
  }> = [
    {
      key: "monitored",
      label: "PRs monitored",
      description: "Pull requests checked during this reporting period.",
      value: optionalNumber(activity, "prsWithMonitoringActivity"),
    },
    {
      key: "issues",
      label: "Issues identified",
      description: "New CI failures found on watched pull requests.",
      value: optionalNumber(activity, "newFailuresDetected"),
    },
    {
      key: "attempted",
      label: "Fixes attempted by Tirion",
      description: "Workspace fixes prepared and checked by Tirion.",
      value: optionalNumber(activity, "fixesProposed"),
    },
    {
      key: "verified",
      label: "Fixes that passed verification",
      description: "Fixes that cleared workspace checks before any push.",
      value: optionalNumber(repair, "fixesVerified"),
    },
    {
      key: "pushed",
      label: "Fixes successfully pushed",
      description: "Fixes that reached GitHub as a pushed commit.",
      value: optionalNumber(repair, "fixesPushed"),
    },
  ];
  return definitions.flatMap(({ key, label, description, value }) =>
    value === null ? [] : [{ key, label, value, description }]
  );
}

function reconciliationLines(
  repair: Record<string, unknown>,
  reliability: Record<string, unknown>
): string[] {
  const recovery = record(reliability.recoveryEvents);
  const lines: string[] = [];
  const push = (count: number, label: string) => {
    if (count > 0) lines.push(`${plural(count, label)}`);
  };

  push(numberOrZero(repair, "interruptedWorkflows"), "interrupted or stale workflow");
  push(numberOrZero(recovery, "workflowInterrupted"), "workflow_interrupted event");
  push(numberOrZero(recovery, "markedStale"), "marked_stale event");
  push(numberOrZero(recovery, "workflowResumed"), "workflow_resumed event");
  push(numberOrZero(reliability, "runnerJobsFailed"), "failed runner job");
  push(numberOrZero(reliability, "runnerJobsExhausted"), "exhausted runner job");
  push(numberOrZero(reliability, "runnerJobRetries"), "runner job retry");
  push(numberOrZero(reliability, "monitoringRunFailures"), "failed monitoring run");

  const lastError = record(reliability.lastSystemError);
  const message = text(lastError, "message");
  if (message) {
    const source = text(lastError, "source") ?? "system";
    const at = text(lastError, "at");
    lines.push(`Last system error (${source}${at ? `, ${at}` : ""}): ${message}`);
  }
  return lines;
}

function workflowReferences(highlights: Record<string, unknown>, human: Record<string, unknown>): WorkflowReference[] {
  const byRun = new Map<string, WorkflowReference>();
  const add = (
    omegaRunId: string | null,
    context: string,
    workspaceId: string | null = null,
    commitSha: string | null = null,
    approvalRecordId: number | null = null
  ) => {
    if (!omegaRunId) return;
    const existing = byRun.get(omegaRunId) ?? {
      omegaRunId,
      contexts: [],
      workspaceId: null,
      commitSha: null,
      approvalRecordId: null,
    };
    if (!existing.contexts.includes(context)) existing.contexts.push(context);
    existing.workspaceId = existing.workspaceId ?? workspaceId;
    existing.commitSha = existing.commitSha ?? commitSha;
    existing.approvalRecordId = existing.approvalRecordId ?? approvalRecordId;
    byRun.set(omegaRunId, existing);
  };

  for (const fix of items(highlights, "pushedFixes")) {
    const pr = prNumber(fix);
    add(
      text(fix, "omegaRunId"),
      `Pushed fix${pr !== null ? ` · PR #${pr}` : ""}`,
      text(fix, "workspaceId"),
      text(fix, "pushedCommitSha")
    );
  }
  for (const failed of items(highlights, "failedWorkflows")) {
    const pr = prNumber(failed);
    add(text(failed, "omegaRunId"), `Failed workflow${pr !== null ? ` · PR #${pr}` : ""}`);
  }
  for (const pending of items(human, "pendingNow")) {
    const pr = prNumber(pending);
    add(text(pending, "omegaRunId"), `Awaiting approval${pr !== null ? ` · PR #${pr}` : ""}`);
  }
  for (const decision of items(human, "decisions")) {
    const pr = prNumber(decision);
    const approvalId = optionalNumber(decision, "approvalRecordId");
    add(
      text(decision, "omegaRunId"),
      `Decision ${text(decision, "decision") ?? "recorded"}${pr !== null ? ` · PR #${pr}` : ""}${approvalId !== null ? ` · approval #${approvalId}` : ""}`,
      null,
      text(record(decision.pushOutcome), "pushedCommitSha"),
      approvalId
    );
  }
  return [...byRun.values()];
}

export function buildReportBriefing(report: NightlyReportRecord): ReportBriefing {
  const summary = record(report.summary);
  const activity = record(summary.activity);
  const repair = record(summary.repairOutcomes);
  const human = record(summary.humanIntervention);
  const reliability = record(summary.reliability);
  const highlights = record(summary.highlights);

  return {
    reportDateLabel: formatReportDate(report.reportDate),
    cards: summaryCards(repair),
    attention: attentionItems(repair, human, reliability, highlights),
    workCompleted: workCompletedMetrics(activity, repair),
    technical: {
      periodStart: text(report, "periodStart"),
      periodEnd: text(report, "periodEnd"),
      timezone: text(report, "timezone"),
      generatedAt: text(report, "generatedAt"),
      generationSource: text(report, "generationSource"),
      reportId: report.id,
      summaryVersion: optionalNumber(summary, "version"),
      approvalsGranted: numberOrZero(human, "approvalsGranted"),
      approvalsRejected: numberOrZero(human, "approvalsRejected"),
      reconciliation: reconciliationLines(repair, reliability),
      workflowReferences: workflowReferences(highlights, human),
    },
  };
}

/** Compact history row values, read from the same persisted summary. */
export interface ReportHistoryEntry {
  id: number;
  reportDate: string;
  reportDateLabel: string;
  fixesPushed: number;
  fixesVerified: number;
  itemsAwaitingApproval: number;
  workflowFailures: number;
}

export function buildReportHistoryEntry(report: NightlyReportRecord): ReportHistoryEntry {
  const summary = record(report.summary);
  const repair = record(summary.repairOutcomes);
  return {
    id: report.id,
    reportDate: report.reportDate,
    reportDateLabel: formatReportDate(report.reportDate),
    fixesPushed: numberOrZero(repair, "fixesPushed"),
    fixesVerified: numberOrZero(repair, "fixesVerified"),
    itemsAwaitingApproval: numberOrZero(repair, "fixesAwaitingApproval"),
    workflowFailures: numberOrZero(repair, "failedWorkflows"),
  };
}
