"use client";

import { useCallback, useEffect, useState } from "react";
import { formatDuration, formatRelative, formatTimestamp } from "@/lib/dashboard/format";
import { StatusBadge } from "./status-badge";
import { EmptyState, ErrorNote } from "./states";

interface RunnerHealthPayload {
  available: boolean;
  reason?: string;
  snapshot?: Record<string, unknown>;
}

interface RunnerSnapshot {
  status?: string;
  instanceId?: string;
  startedAt?: string | null;
  uptimeMs?: number | null;
  lastPollAt?: string | null;
  nextPollAt?: string | null;
  pollCount?: number;
  consecutiveCycleFailures?: number;
  circuitBreaker?: { state?: string; openedAt?: string | null; cooldownUntil?: string | null };
  queue?: Record<string, number>;
  workers?: Array<{ workerId: number; state: string; currentJob: { prNumber: number } | null }>;
  lastError?: { message: string; at: string; phase: string } | null;
  rateLimit?: { blocked?: boolean; blockedUntil?: string | null; throttledResponses?: number };
  diskGuard?: { ok?: boolean; freeBytes?: number | null; reasons?: string[] };
  lastCycle?: {
    startedAt?: string;
    finishedAt?: string | null;
    durationMs?: number | null;
    synced?: boolean;
    enqueued?: number;
    errors?: string[];
    blockedReason?: string | null;
  } | null;
}

const REFRESH_MS = 30_000;

export function RunnerHealthPanel({ compact = false }: { compact?: boolean }) {
  const [payload, setPayload] = useState<RunnerHealthPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/runner/health", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`Health proxy returned HTTP ${response.status}`);
      }
      const data = (await response.json()) as RunnerHealthPayload;
      setPayload(data);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Failed to load runner health");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  if (loading) {
    return (
      <div className="card">
        <div className="row">
          <span className="spinner" /> <span className="muted">Loading runner health…</span>
        </div>
      </div>
    );
  }

  if (error) {
    return <ErrorNote title="Runner health unavailable">{error}</ErrorNote>;
  }

  if (!payload?.available || !payload.snapshot) {
    return (
      <EmptyState
        title="Runner is not running"
        hint={payload?.reason ?? "Start the supervised runner with `npm run runner` to see live health."}
      />
    );
  }

  const snapshot = payload.snapshot as RunnerSnapshot;
  const status = String(snapshot.status ?? "unknown");

  return (
    <div className="card">
      <div className="spread" style={{ marginBottom: 12 }}>
        <div className="row">
          <StatusBadge status={status === "running" ? "ok" : status === "error" ? "error" : "pending"} label={`Runner ${status}`} />
          {snapshot.instanceId ? (
            <span className="faint small mono truncate">{snapshot.instanceId}</span>
          ) : null}
        </div>
        <button type="button" className="button small" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      <div className="kv-grid">
        <div className="kv-item">
          <div className="kv-key">Uptime</div>
          <div className="kv-value">{formatDuration(snapshot.uptimeMs)}</div>
        </div>
        <div className="kv-item">
          <div className="kv-key">Poll count</div>
          <div className="kv-value">{snapshot.pollCount ?? "—"}</div>
        </div>
        <div className="kv-item">
          <div className="kv-key">Last poll</div>
          <div className="kv-value">
            {snapshot.lastPollAt ? `${formatRelative(snapshot.lastPollAt)} · ${formatTimestamp(snapshot.lastPollAt)}` : "—"}
          </div>
        </div>
        <div className="kv-item">
          <div className="kv-key">Next poll</div>
          <div className="kv-value">{formatTimestamp(snapshot.nextPollAt)}</div>
        </div>
        <div className="kv-item">
          <div className="kv-key">Consecutive cycle failures</div>
          <div className="kv-value">{snapshot.consecutiveCycleFailures ?? 0}</div>
        </div>
        <div className="kv-item">
          <div className="kv-key">Circuit breaker</div>
          <div className="kv-value">
            <StatusBadge
              status={
                snapshot.circuitBreaker?.state === "closed"
                  ? "ok"
                  : snapshot.circuitBreaker?.state === "open"
                    ? "error"
                    : "pending"
              }
              label={snapshot.circuitBreaker?.state ?? "unknown"}
            />
            {snapshot.circuitBreaker?.cooldownUntil ? (
              <span className="faint small"> · cooldown until {formatTimestamp(snapshot.circuitBreaker.cooldownUntil)}</span>
            ) : null}
          </div>
        </div>
      </div>

      {snapshot.queue ? (
        <div style={{ marginTop: 14 }}>
          <div className="kv-key" style={{ marginBottom: 5 }}>Job queue</div>
          <div className="row">
            {Object.entries(snapshot.queue).map(([key, value]) => (
              <span key={key} className="badge neutral">
                {key}: {value}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {snapshot.workers?.length ? (
        <div style={{ marginTop: 12 }}>
          <div className="kv-key" style={{ marginBottom: 5 }}>Workers</div>
          {snapshot.workers.map((worker) => (
            <div key={worker.workerId} className="small muted">
              Worker {worker.workerId}:{" "}
              {worker.state === "running" && worker.currentJob
                ? `running PR #${worker.currentJob.prNumber}`
                : worker.state}
            </div>
          ))}
        </div>
      ) : null}

      {!compact && snapshot.rateLimit ? (
        <div style={{ marginTop: 12 }}>
          <div className="kv-key" style={{ marginBottom: 5 }}>GitHub rate limit</div>
          <div className="small muted">
            {snapshot.rateLimit.blocked
              ? `Blocked until ${formatTimestamp(snapshot.rateLimit.blockedUntil)}`
              : "Not blocked"}
            {snapshot.rateLimit.throttledResponses
              ? ` · ${snapshot.rateLimit.throttledResponses} throttled responses observed`
              : ""}
          </div>
        </div>
      ) : null}

      {!compact && snapshot.diskGuard ? (
        <div style={{ marginTop: 12 }}>
          <div className="kv-key" style={{ marginBottom: 5 }}>Disk guard</div>
          <div className="small muted">
            {snapshot.diskGuard.ok ? "OK" : "Warning"} · free{" "}
            {snapshot.diskGuard.freeBytes !== null && snapshot.diskGuard.freeBytes !== undefined
              ? `${Math.round(snapshot.diskGuard.freeBytes / 1024 / 1024)} MB`
              : "—"}
            {snapshot.diskGuard.reasons?.length ? ` · ${snapshot.diskGuard.reasons.join(", ")}` : ""}
          </div>
        </div>
      ) : null}

      {snapshot.lastCycle ? (
        <div style={{ marginTop: 12 }}>
          <div className="kv-key" style={{ marginBottom: 5 }}>Last cycle</div>
          <div className="small muted">
            {formatTimestamp(snapshot.lastCycle.startedAt)} ·{" "}
            {formatDuration(snapshot.lastCycle.durationMs)} · synced{" "}
            {snapshot.lastCycle.synced ? "yes" : "no"} · enqueued{" "}
            {snapshot.lastCycle.enqueued ?? 0}
            {snapshot.lastCycle.blockedReason
              ? ` · blocked: ${snapshot.lastCycle.blockedReason}`
              : ""}
          </div>
          {snapshot.lastCycle.errors?.length ? (
            <div className="small" style={{ color: "var(--danger)", marginTop: 3 }}>
              {snapshot.lastCycle.errors.join("; ")}
            </div>
          ) : null}
        </div>
      ) : null}

      {snapshot.lastError ? (
        <div style={{ marginTop: 12 }}>
          <div className="kv-key" style={{ marginBottom: 5 }}>Last error</div>
          <div className="timeline-stage-error">
            [{snapshot.lastError.phase}] {snapshot.lastError.message} ·{" "}
            {formatTimestamp(snapshot.lastError.at)}
          </div>
        </div>
      ) : null}
    </div>
  );
}