import { createHash, randomUUID } from "node:crypto";

/** Unique per process; PIDs alone are not safe because they can be reused. */
export function createInstanceId(): string {
  return `pr-nightwatch-${process.pid}-${randomUUID()}`;
}

/**
 * Temporary lifecycle key used until Omega mints the real run id. It is never
 * treated as an Omega id outside of the initial queued/running window.
 */
export function createProvisionalRunId(instanceId: string): string {
  return `local:${instanceId}:${randomUUID()}`;
}

export function isProvisionalRunId(runId: string): boolean {
  return runId.startsWith("local:");
}

export interface PushIntentKeyInput {
  omegaRunId?: string | null;
  approvalId?: string | null;
  prNumber: number;
  workspaceId: string;
  originalHeadSha: string;
}

/** Stable idempotency key: one intended push per approval and original head SHA. */
export function createPushIntentKey(input: PushIntentKeyInput): string {
  const parts = [
    "push-intent-v1",
    input.omegaRunId ?? "",
    input.approvalId ?? "",
    String(input.prNumber),
    input.workspaceId,
    input.originalHeadSha,
  ];
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}
