export interface WorkflowApprovalBinding {
  prNumber: number;
  workspaceId: string;
  headBranch: string;
  baseBranch: string;
  headSha: string;
}

export type WorkflowApprovalBindingResult =
  | {
      ok: true;
      binding: WorkflowApprovalBinding;
    }
  | {
      ok: false;
      missing: string[];
      mismatch: string | null;
    };

export interface WorkflowStepLike {
  nodeId: string;
  kind?: string;
  status: string;
  output?: unknown;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readStepContent(
  steps: readonly WorkflowStepLike[],
  nodeId: string
): Record<string, unknown> | null {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.nodeId === nodeId && step.status === "succeeded") {
      const output = asPlainObject(step.output);
      if (!output) {
        return null;
      }
      return asPlainObject(output.content) ?? output;
    }
  }
  return null;
}

function findPrItem(
  prMonitorContent: Record<string, unknown> | null,
  prNumber: number
): Record<string, unknown> | null {
  if (!prMonitorContent || !Array.isArray(prMonitorContent.pullRequests)) {
    return null;
  }
  const items = prMonitorContent.pullRequests
    .map(asPlainObject)
    .filter((item): item is Record<string, unknown> => item !== null);

  const exact = items.find(
    (item) => item.prNumber === prNumber || item.number === prNumber
  );
  if (exact) {
    return exact;
  }

  if (
    items.length === 1 &&
    items[0].prNumber === undefined &&
    items[0].number === undefined
  ) {
    return items[0];
  }

  return null;
}

/**
 * Extracts and cross-checks PR/workspace/branch/SHA binding fields from
 * authoritative Omega workflow step outputs.
 */
export function extractWorkflowApprovalBinding(
  steps: readonly WorkflowStepLike[],
  prNumber: number
): WorkflowApprovalBindingResult {
  const prMonitor = readStepContent(steps, "pr_monitor");
  const codingWorker = readStepContent(steps, "coding_worker");
  const verification = readStepContent(steps, "verification");
  const sonarqubeGate = readStepContent(steps, "sonarqube_gate");

  const prItem = findPrItem(prMonitor, prNumber);

  const headBranch = asNonEmptyString(prItem?.headBranch);
  const baseBranch = asNonEmptyString(prItem?.baseBranch);
  const prHeadSha = asNonEmptyString(prItem?.headSha);

  if (
    codingWorker &&
    codingWorker.prNumber !== undefined &&
    codingWorker.prNumber !== prNumber
  ) {
    return {
      ok: false,
      missing: [],
      mismatch: `coding_worker output PR #${String(codingWorker.prNumber)} does not match PR #${prNumber}.`,
    };
  }

  const workspaceId = asNonEmptyString(codingWorker?.workspaceId);
  const codingHeadSha =
    asNonEmptyString(codingWorker?.originalHeadSha) ??
    asNonEmptyString(codingWorker?.headSha);

  if (
    verification &&
    verification.prNumber !== undefined &&
    verification.prNumber !== prNumber
  ) {
    return {
      ok: false,
      missing: [],
      mismatch: `verification output PR #${String(verification.prNumber)} does not match PR #${prNumber}.`,
    };
  }

  const verificationWorkspaceId = asNonEmptyString(verification?.workspaceId);
  if (
    workspaceId &&
    verificationWorkspaceId &&
    verificationWorkspaceId !== workspaceId
  ) {
    return {
      ok: false,
      missing: [],
      mismatch: `verification workspace '${verificationWorkspaceId}' does not match coding_worker workspace '${workspaceId}'.`,
    };
  }

  if (
    sonarqubeGate &&
    sonarqubeGate.prNumber !== undefined &&
    sonarqubeGate.prNumber !== prNumber
  ) {
    return {
      ok: false,
      missing: [],
      mismatch: `sonarqube_gate output PR #${String(sonarqubeGate.prNumber)} does not match PR #${prNumber}.`,
    };
  }

  const verificationHeadSha =
    asNonEmptyString(verification?.originalHeadSha) ??
    asNonEmptyString(verification?.headSha);
  const sonarHeadSha = asNonEmptyString(sonarqubeGate?.headSha);

  const shaCandidates: Array<[string, string]> = [];
  if (prHeadSha) shaCandidates.push(["pr_monitor", prHeadSha]);
  if (codingHeadSha) shaCandidates.push(["coding_worker", codingHeadSha]);
  if (verificationHeadSha) shaCandidates.push(["verification", verificationHeadSha]);
  if (sonarHeadSha) shaCandidates.push(["sonarqube_gate", sonarHeadSha]);

  const headSha = codingHeadSha ?? prHeadSha;
  if (headSha) {
    for (const [source, candidate] of shaCandidates) {
      if (candidate !== headSha) {
        return {
          ok: false,
          missing: [],
          mismatch: `${source} head SHA (${candidate}) does not match workflow head SHA (${headSha}).`,
        };
      }
    }
  }

  const missing: string[] = [];
  if (!workspaceId) missing.push("workspace_id");
  if (!headBranch) missing.push("head_branch");
  if (!baseBranch) missing.push("base_branch");
  if (!headSha) missing.push("head_sha");

  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      mismatch: null,
    };
  }

  return {
    ok: true,
    binding: {
      prNumber,
      workspaceId: workspaceId!,
      headBranch: headBranch!,
      baseBranch: baseBranch!,
      headSha: headSha!,
    },
  };
}
