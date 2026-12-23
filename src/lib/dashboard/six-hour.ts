import fs from "node:fs";
import path from "node:path";

/**
 * Read-only reader for the preserved six-hour supervised reliability test
 * evidence under artifacts/six-hour-run/. Nothing here mutates or regenerates
 * the original evidence files.
 */

export interface SixHourTestSummary {
  available: boolean;
  error: string | null;
  data: SixHourEvidence | null;
  healthSnapshotCount: number;
  intervalSnapshotCount: number;
}

export interface SixHourEvidence {
  phase: string;
  authorization: string;
  startTimestampUtc: string;
  plannedEndTimestampUtc: string;
  durationHours: number;
  runner: {
    pid: number;
    instanceId: string;
    startedAt: string;
    healthEndpoint: string;
  };
  configuration: {
    allowAutonomousPush: string;
    runnerPollIntervalMs: number;
    collector: { intervalSeconds: number; iterations: number };
  };
  preStartUnplannedExecution: {
    documentedAt: string;
    note: string;
  } | null;
  restart: {
    status: string;
    sigtermSentAtUtc: string;
    shutdownStarted: string;
    shutdownComplete: string;
    shutdownDrained: boolean;
    postRestartStartedAt: string;
    workflowResumedOrPush: boolean;
    pushApprovalsUnchanged: number;
  };
  finalization: {
    status: string;
    sixHoursElapsedAtUtc: string;
    runnerShutdownStarted: string;
    runnerShutdownComplete: string;
    runnerShutdownDrained: boolean;
    runnerShutdownPollCount: number;
    collector: string;
    outcome: string;
    originalEvidencePreservedInPlace: boolean;
  };
}

const EVIDENCE_DIR = path.resolve(process.cwd(), "artifacts/six-hour-run");
const SUMMARY_PATH = path.join(EVIDENCE_DIR, "execution-summary.json");
const HEALTH_DIR = path.join(EVIDENCE_DIR, "health");

export function getSixHourTestSummary(): SixHourTestSummary {
  let healthSnapshotCount = 0;
  let intervalSnapshotCount = 0;
  try {
    const files = fs.readdirSync(HEALTH_DIR);
    const snapshots = files.filter((file) => file.startsWith("snapshot-"));
    healthSnapshotCount = snapshots.length;
    intervalSnapshotCount = snapshots.filter((file) =>
      file.includes("-interval")
    ).length;
  } catch {
    // Health dir missing; counts stay at 0 and the page notes it.
  }

  try {
    const raw = fs.readFileSync(SUMMARY_PATH, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const data: SixHourEvidence = {
      phase: String(parsed.phase ?? "unknown"),
      authorization: String(parsed.authorization ?? ""),
      startTimestampUtc: String(parsed.startTimestampUtc ?? ""),
      plannedEndTimestampUtc: String(parsed.plannedEndTimestampUtc ?? ""),
      durationHours: Number(parsed.durationHours ?? 0),
      runner: {
        pid: Number((parsed.runner as Record<string, unknown>)?.pid ?? 0),
        instanceId: String(
          (parsed.runner as Record<string, unknown>)?.instanceId ?? ""
        ),
        startedAt: String((parsed.runner as Record<string, unknown>)?.startedAt ?? ""),
        healthEndpoint: String(
          (parsed.runner as Record<string, unknown>)?.healthEndpoint ?? ""
        ),
      },
      configuration: {
        allowAutonomousPush: String(
          (parsed.configuration as Record<string, Record<string, unknown>>)?.ALLOW_AUTONOMOUS_PUSH ?? "false"
        ),
        runnerPollIntervalMs: Number(
          (parsed.configuration as Record<string, unknown>)?.RUNNER_POLL_INTERVAL_MS ?? 0
        ),
        collector: {
          intervalSeconds: Number(
            (
              (parsed.configuration as Record<string, Record<string, unknown>>)?.collector ??
              {}
            )?.intervalSeconds ?? 0
          ),
          iterations: Number(
            (
              (parsed.configuration as Record<string, Record<string, unknown>>)?.collector ??
              {}
            )?.iterations ?? 0
          ),
        },
      },
      preStartUnplannedExecution: parsed.preStartUnplannedExecution
        ? {
            documentedAt: String(
              (parsed.preStartUnplannedExecution as Record<string, unknown>).documentedAt ?? ""
            ),
            note: String(
              (parsed.preStartUnplannedExecution as Record<string, unknown>).note ?? ""
            ),
          }
        : null,
      restart: {
        status: String((parsed.restart as Record<string, unknown>)?.status ?? ""),
        sigtermSentAtUtc: String((parsed.restart as Record<string, unknown>)?.sigtermSentAtUtc ?? ""),
        shutdownStarted: String((parsed.restart as Record<string, unknown>)?.shutdownStarted ?? ""),
        shutdownComplete: String((parsed.restart as Record<string, unknown>)?.shutdownComplete ?? ""),
        shutdownDrained: Boolean((parsed.restart as Record<string, unknown>)?.shutdownDrained),
        postRestartStartedAt: String(
          (parsed.restart as Record<string, unknown>)?.postRestartStartedAt ?? ""
        ),
        workflowResumedOrPush: Boolean(
          (parsed.restart as Record<string, unknown>)?.workflowResumedOrPush
        ),
        pushApprovalsUnchanged: Number(
          (parsed.restart as Record<string, unknown>)?.pushApprovalsUnchanged ?? 0
        ),
      },
      finalization: {
        status: String((parsed.finalization as Record<string, unknown>)?.status ?? ""),
        sixHoursElapsedAtUtc: String(
          (parsed.finalization as Record<string, unknown>)?.sixHoursElapsedAtUtc ?? ""
        ),
        runnerShutdownStarted: String(
          (parsed.finalization as Record<string, unknown>)?.runnerShutdownStarted ?? ""
        ),
        runnerShutdownComplete: String(
          (parsed.finalization as Record<string, unknown>)?.runnerShutdownComplete ?? ""
        ),
        runnerShutdownDrained: Boolean(
          (parsed.finalization as Record<string, unknown>)?.runnerShutdownDrained
        ),
        runnerShutdownPollCount: Number(
          (parsed.finalization as Record<string, unknown>)?.runnerShutdownPollCount ?? 0
        ),
        collector: String((parsed.finalization as Record<string, unknown>)?.collector ?? ""),
        outcome: String((parsed.finalization as Record<string, unknown>)?.outcome ?? ""),
        originalEvidencePreservedInPlace: Boolean(
          (parsed.finalization as Record<string, unknown>)?.originalEvidencePreservedInPlace
        ),
      },
    };
    return { available: true, error: null, data, healthSnapshotCount, intervalSnapshotCount };
  } catch (error) {
    return {
      available: false,
      error: error instanceof Error ? error.message : String(error),
      data: null,
      healthSnapshotCount,
      intervalSnapshotCount,
    };
  }
}