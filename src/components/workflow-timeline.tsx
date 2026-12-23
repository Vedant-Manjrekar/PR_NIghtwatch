"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { StageDetails, StageState, WorkflowStageView } from "@/lib/dashboard/timeline";
import { WORKFLOW_STAGE_DESCRIPTIONS } from "@/lib/dashboard/timeline";
import { formatRelative, formatTimestamp } from "@/lib/dashboard/format";
import { StatusBadge } from "@/components/status-badge";

const STATE_LABEL: Record<StageState, string> = {
  completed: "Done",
  running: "Running",
  failed: "Failed",
  waiting_approval: "Needs approval",
  pending: "Pending",
  skipped: "Skipped",
};

export type { StageDetailItem, StageDetails } from "@/lib/dashboard/timeline";

interface Props {
  stages: WorkflowStageView[];
  /** Per-stage extra details, keyed by stage id. */
  detailsByStageId?: Record<string, StageDetails | undefined>;
  /** Compact mode reduces padding further (used in nested contexts). */
  compact?: boolean;
}

function StageStateIcon({ state }: { state: StageState }) {
  switch (state) {
    case "completed":
      return (
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="3.5 8.5 6.5 11.5 12.5 4.5" />
        </svg>
      );
    case "failed":
      return (
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
          <line x1="4.5" y1="4.5" x2="11.5" y2="11.5" />
          <line x1="11.5" y1="4.5" x2="4.5" y2="11.5" />
        </svg>
      );
    case "running":
      return (
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M8 2.5a5.5 5.5 0 1 1-4.8 2.8" />
        </svg>
      );
    case "waiting_approval":
      return (
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <line x1="6" y1="4.5" x2="6" y2="11.5" />
          <line x1="10" y1="4.5" x2="10" y2="11.5" />
        </svg>
      );
    case "skipped":
      return (
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <line x1="4" y1="8" x2="12" y2="8" />
        </svg>
      );
    case "pending":
    default:
      return (
        <svg viewBox="0 0 16 16" width="8" height="8" fill="currentColor">
          <circle cx="8" cy="8" r="3" />
        </svg>
      );
  }
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return "<1s";
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

function durationForStage(stage: WorkflowStageView, nowMs: number | null): string {
  const start = stage.startedAt ? new Date(stage.startedAt).getTime() : NaN;
  if (!Number.isFinite(start)) return "—";

  if (stage.state === "running") {
    if (nowMs === null) return "—";
    return formatDurationMs(Math.max(0, nowMs - start));
  }

  const endIso =
    stage.completedAt ??
    (stage.state === "failed" || stage.state === "waiting_approval" || stage.state === "completed"
      ? stage.timestamp
      : null);
  const end = endIso ? new Date(endIso).getTime() : NaN;
  if (!Number.isFinite(end)) {
    return "—";
  }
  return formatDurationMs(Math.max(0, end - start));
}

function metaForStage(stage: WorkflowStageView): string | null {
  if (stage.state === "pending" || stage.state === "skipped") return null;
  if (stage.state === "running") {
    return stage.startedAt ? `Started ${formatRelative(stage.startedAt)}` : "In progress";
  }
  if (stage.state === "waiting_approval") {
    return stage.startedAt ? `Waiting since ${formatRelative(stage.startedAt)}` : "Awaiting review";
  }
  const end = stage.completedAt ?? stage.timestamp;
  if (!end) {
    return null;
  }
  const verb = stage.state === "failed" ? "Failed" : "Completed";
  return `${verb} ${formatRelative(end)}`;
}

export function WorkflowTimeline({ stages, detailsByStageId, compact }: Props) {
  const [nowMs, setNowMs] = useState<number | null>(null);
  const hasRunning = stages.some((s) => s.state === "running");
  useEffect(() => {
    if (!hasRunning) return;
    const update = () => setNowMs(Date.now());
    update();
    const id = setInterval(update, 1000);
    return () => clearInterval(id);
  }, [hasRunning]);

  return (
    <div className={`timeline${compact ? " timeline-compact" : ""}`}>
      {stages.map((stage) => {
        const details = detailsByStageId?.[stage.id] ?? stage.details;
        const hasDetails =
          !!details &&
          (!!details.summary || !!details.error || (details.items?.length ?? 0) > 0);
        const duration = durationForStage(stage, nowMs);
        const meta = metaForStage(stage);
        const description = WORKFLOW_STAGE_DESCRIPTIONS[stage.id];
        const showMessage = stage.message && stage.state === "failed";
        const showInlineMessage = stage.message && stage.state !== "failed";
        const badgeStatus =
          stage.badgeLabel?.toLowerCase() === "pending"
            ? "pending"
            : stage.badgeLabel?.toLowerCase() === "unavailable"
              ? "unavailable"
              : stage.badgeLabel?.toLowerCase() === "cancelled"
                ? "cancelled"
                : stage.state;

        return (
          <div key={stage.id} className={`timeline-stage ${stage.state}`} data-stage-id={stage.id} data-stage-state={stage.state}>
            <div className="timeline-marker" aria-hidden="true">
              <div className={`timeline-node ${stage.state}`}>
                <StageStateIcon state={stage.state} />
              </div>
              <div className="timeline-line" />
            </div>
            <div className="timeline-body">
              <div className="timeline-stage-title">
                <div className="timeline-stage-heading">
                  <span className="timeline-stage-name">{stage.label}</span>
                  {description ? <p className="timeline-stage-desc">{description}</p> : null}
                </div>
                <div className="timeline-stage-right">
                  <span
                    className={`timeline-duration ${duration === "—" ? "is-empty" : ""}`}
                    title={
                      stage.startedAt
                        ? `Started: ${formatTimestamp(stage.startedAt)}${stage.completedAt ? `\nEnded: ${formatTimestamp(stage.completedAt)}` : ""}`
                        : "Timing not recorded"
                    }
                  >
                    {duration}
                  </span>
                  <StatusBadge
                    status={badgeStatus}
                    label={stage.badgeLabel ?? STATE_LABEL[stage.state]}
                  />
                </div>
              </div>

              {meta ? <div className="timeline-stage-meta">{meta}</div> : null}

              {showMessage ? (
                <div className="timeline-stage-error" role="status">
                  {stage.message}
                </div>
              ) : null}

              {showInlineMessage ? (
                <div className="timeline-stage-meta timeline-stage-note">{stage.message}</div>
              ) : null}

              {hasDetails && details ? (
                <details className="timeline-details" open={stage.state === "failed" && !compact}>
                  <summary>Stage details</summary>
                  <div className="timeline-details-body">
                    {details.summary ? <p className="timeline-detail-summary">{details.summary}</p> : null}
                    {details.error && details.error !== stage.message ? (
                      <div className="timeline-stage-error">{details.error}</div>
                    ) : null}
                    {details.items && details.items.length > 0 ? (
                      <dl className="timeline-detail-grid">
                        {details.items.map((item, i) => (
                          <div key={`${item.label}-${i}`} className="timeline-detail-item">
                            <dt>{item.label}</dt>
                            <dd
                              className={[
                                item.mono ? "mono" : "",
                                item.tone === "muted" ? "muted" : "",
                                item.tone === "danger" ? "text-danger" : "",
                                item.tone === "success" ? "text-success" : "",
                              ]
                                .filter(Boolean)
                                .join(" ") || undefined}
                            >
                              {item.href ? (
                                item.href.startsWith("http") ? (
                                  <a
                                    href={item.href}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="link-accent"
                                  >
                                    {item.value} ↗
                                  </a>
                                ) : (
                                  <Link href={item.href} className="link-accent">
                                    {item.value}
                                  </Link>
                                )
                              ) : (
                                item.value
                              )}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    ) : null}
                  </div>
                </details>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
