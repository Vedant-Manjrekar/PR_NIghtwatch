import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AgentWorkflow,
  AgentWorkflowRunOutput,
  JsonObject,
} from "@future-agi/omega-core";
import { createPrNightwatchTools, type FetchLike } from "./tools";
import type Database from "better-sqlite3";
import { loadConfig } from "../src/config/env";
import { getDb } from "../src/db/client";
import { OrchestrationRunsRepository } from "../src/db/repositories/orchestration-runs";
import { PullRequestsRepository } from "../src/db/repositories/pull-requests";
import { PushRecordsRepository } from "../src/db/repositories/push-records";
import { extractWorkflowApprovalBinding } from "../src/lib/agents/github-push/approval-binding";
import { ConflictError } from "../src/lib/errors";
import { systemClock, type Clock } from "../src/lib/recovery/clock";
import {
  ExecutionLeaseController,
  executionOwnershipAt,
} from "../src/lib/recovery/execution-lease";
import {
  createInstanceId,
  createProvisionalRunId,
  isProvisionalRunId,
} from "../src/lib/recovery/ids";
import {
  assertRemoteHeadUnchanged,
  createRemoteHeadReader,
  type RemoteHeadReader,
} from "../src/lib/recovery/remote-head";

export interface RunOmegaWorkflowOptions {
  prNumber: number;
  findingIndex?: number;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  runStorePath?: string;
  workflowPath?: string;
  db?: Database.Database;
  clock?: Clock;
  instanceId?: string;
  heartbeatMs?: number;
  leaseMs?: number;
  scheduleHeartbeat?: boolean;
  remoteHeadReader?: RemoteHeadReader;
}

export interface RunOmegaWorkflowResult {
  runId: string;
  workflowId: string;
  status: AgentWorkflowRunOutput["status"];
  output: AgentWorkflowRunOutput["output"];
  runStorePath: string | null;
  steps: AgentWorkflowRunOutput["steps"];
}

export function loadWorkflowDefinition(
  workflowPath = path.resolve(process.cwd(), "omega/omega.workflow.json")
): AgentWorkflow {
  const raw = fs.readFileSync(workflowPath, "utf8");
  return JSON.parse(raw) as AgentWorkflow;
}

const APPROVAL_NODE_ID = "push_approval";
const PUSH_NODE_ID = "github_push";
const DEFAULT_APPROVAL_ID = "github-push-approval";

type WorkflowStep = AgentWorkflowRunOutput["steps"][number];

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asSmallString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function logOrchestrationIndexError(action: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.warn(`[orchestration-index] failed to ${action}: ${detail}`);
}

function withOrchestrationIndex(
  repo: OrchestrationRunsRepository | null,
  action: string,
  fn: (repo: OrchestrationRunsRepository) => void
): void {
  if (!repo) {
    return;
  }
  try {
    fn(repo);
  } catch (error) {
    logOrchestrationIndexError(action, error);
  }
}

function resolveOrchestrationIndex(
  db: Database.Database | undefined
): OrchestrationRunsRepository | null {
  if (!db) {
    return null;
  }
  try {
    return new OrchestrationRunsRepository(db);
  } catch (error) {
    logOrchestrationIndexError("initialize repository", error);
    return null;
  }
}

function workflowApprovalId(workflow: AgentWorkflow): string {
  const node =
    workflow.nodes.find((item) => item.id === APPROVAL_NODE_ID) ??
    workflow.nodes.find((item) => item.kind === "approval");
  return asSmallString(node?.config?.approvalId) ?? DEFAULT_APPROVAL_ID;
}

function stageMetadata(step: WorkflowStep): Record<string, unknown> {
  const output = asPlainObject(step.output);
  const content = asPlainObject(output?.content) ?? output;
  return {
    nodeId: step.nodeId,
    kind: step.kind,
    stepStatus: step.status,
    superstep: step.superstep,
    ...(typeof content?.overallStatus === "string"
      ? { overallStatus: content.overallStatus }
      : {}),
    ...(typeof content?.gateStatus === "string"
      ? { gateStatus: content.gateStatus }
      : {}),
    ...(typeof content?.passed === "boolean"
      ? { passed: content.passed }
      : {}),
    ...(typeof content?.status === "string"
      ? { status: content.status }
      : {}),
    ...(typeof content?.workspaceId === "string"
      ? { hasWorkspace: content.workspaceId.trim().length > 0 }
      : {}),
    ...(typeof content?.reason === "string"
      ? { reason: content.reason }
      : {}),
  };
}

function recordStageSummaries(
  repo: OrchestrationRunsRepository,
  runId: string,
  steps: readonly WorkflowStep[]
): void {
  const seen = new Set(
    repo
      .listEvents(runId)
      .filter((event) => event.eventType === "stage_completed")
      .map((event) => {
        const metadata = event.metadata ?? {};
        return `${String(metadata.nodeId ?? "")}:${String(metadata.superstep ?? "")}`;
      })
  );

  for (const step of steps) {
    if (step.status !== "succeeded") {
      continue;
    }
    const key = `${step.nodeId}:${step.superstep}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    repo.recordEvent({
      omegaRunId: runId,
      eventType: "stage_completed",
      currentStage: step.nodeId,
      eventMessage: `Stage ${step.nodeId} completed`,
      eventMetadata: stageMetadata(step),
    });
  }
}

function recordPushOutcome(
  repo: OrchestrationRunsRepository,
  runId: string,
  steps: readonly WorkflowStep[]
): void {
  const pushStep = [...steps].reverse().find((step) => step.nodeId === PUSH_NODE_ID);
  if (!pushStep) {
    return;
  }

  if (pushStep.status === "succeeded") {
    const output = asPlainObject(pushStep.output);
    const content = asPlainObject(output?.content) ?? output;
    const executionRecordId = content?.executionRecordId;
    repo.recordEvent({
      omegaRunId: runId,
      eventType: "push_completed",
      currentStage: PUSH_NODE_ID,
      eventMessage: "GitHub push completed",
      eventMetadata: {
        nodeId: PUSH_NODE_ID,
        pushedCommitSha: asSmallString(content?.pushedCommitSha),
        executionRecordId:
          typeof executionRecordId === "number" && Number.isSafeInteger(executionRecordId)
            ? executionRecordId
            : null,
      },
    });
    return;
  }

  if (pushStep.status === "failed") {
    repo.recordEvent({
      omegaRunId: runId,
      eventType: "push_failed",
      currentStage: PUSH_NODE_ID,
      eventMessage: asSmallString(pushStep.error) ?? "GitHub push failed",
      eventMetadata: { nodeId: PUSH_NODE_ID, stepStatus: pushStep.status },
    });
  }
}

function failedStepMessage(runOutput: AgentWorkflowRunOutput): string | null {
  const failed = runOutput.steps.find((step) => step.status === "failed" && step.error);
  if (failed?.error) {
    return failed.error;
  }
  const output = asPlainObject(runOutput.output);
  return asSmallString(output?.error) ?? asSmallString(output?.reason);
}

function terminalRunState(status: AgentWorkflowRunOutput["status"]) {
  return status === "succeeded" ? "succeeded" : "failed";
}

function stepContent(step: WorkflowStep): Record<string, unknown> | null {
  const output = asPlainObject(step.output);
  return asPlainObject(output?.content) ?? output;
}

/** Re-reads verification and Quality Gate evidence from the authoritative run. */
function assertResumeEvidencePassed(steps: readonly WorkflowStep[]): void {
  const verification = [...steps].reverse().find((step) => step.nodeId === "verification");
  const content = verification ? stepContent(verification) : null;
  if (!content || content.overallStatus !== "passed") {
    throw new ConflictError(
      "Refusing to resume: authoritative verification evidence is missing or not passed",
      { code: "VERIFICATION_NOT_PASSED" }
    );
  }

  const gate = [...steps].reverse().find((step) => step.nodeId === "sonarqube_gate");
  const gateContent = gate ? stepContent(gate) : null;
  if (!gateContent || gateContent.passed !== true || gateContent.gateStatus !== "passed") {
    throw new ConflictError(
      "Refusing to resume: authoritative SonarQube Quality Gate evidence is missing or not passed",
      { code: "QUALITY_GATE_NOT_PASSED" }
    );
  }
}

function markExecutionFailure(input: {
  repo: OrchestrationRunsRepository | null;
  runId: string;
  error: unknown;
  errorCode: string;
  now: string;
  instanceId?: string;
}): void {
  withOrchestrationIndex(input.repo, "record execution failure", () => {
    const repo = input.repo!;
    const current = repo.findByOmegaRunId(input.runId);
    if (!current || current.status === "succeeded" || current.status === "failed" || current.status === "stale") {
      return;
    }
    repo.transitionIf({
      omegaRunId: input.runId,
      expectedStatus: current.status,
      toStatus: "failed",
      eventType: "workflow_failed",
      omegaStatus: "failed",
      completedAt: input.now,
      errorCode: input.errorCode,
      errorMessage: input.error instanceof Error ? input.error.message : String(input.error),
      eventMessage: "Workflow execution failed",
      eventMetadata: { errorCode: input.errorCode },
      eventDedupeKey: `execution-failed:${input.runId}:${input.errorCode}`,
      now: input.now,
      requireInstanceId: input.instanceId ?? null,
    });
  });
}

interface RecordRunOutcomeInput {
  repo: OrchestrationRunsRepository | null;
  /** Stable index key: the original Omega run id, not the continuation id Omega may mint on resume. */
  indexRunId: string;
  workflow: AgentWorkflow;
  runOutput: AgentWorkflowRunOutput;
  prNumber?: number | null;
  findingIndex?: number | null;
  runStorePath: string | null;
  now?: string;
  instanceId?: string;
  resultOmegaRunId?: string | null;
  resumedFromRunId?: string | null;
}

function recordRunOutcome(input: RecordRunOutcomeInput): void {
  const { repo, indexRunId, workflow, runOutput } = input;
  if (!repo) {
    return;
  }

  const now = input.now ?? new Date().toISOString();

  withOrchestrationIndex(repo, "index workflow start", () => {
    repo.createIfMissing({
      omegaRunId: indexRunId,
      workflowId: runOutput.workflowId,
      prNumber: input.prNumber ?? null,
      findingIndex: input.findingIndex ?? null,
      runStorePath: input.runStorePath,
      status: "running",
      omegaStatus: runOutput.status,
      startedAt: runOutput.startedAt,
      eventType: "workflow_started",
      eventDedupeKey: `workflow_started:${indexRunId}`,
      now,
      eventMetadata: {
        source: "omega-cli",
        prNumber: input.prNumber ?? null,
        findingIndex: input.findingIndex ?? null,
      },
    });
  });

  withOrchestrationIndex(repo, "record stage summaries", () => {
    recordStageSummaries(repo, indexRunId, runOutput.steps);
  });

  const waitingStep = runOutput.steps.find((step) => step.status === "waiting");
  if (runOutput.status === "waiting") {
    withOrchestrationIndex(repo, "record approval request", () => {
      repo.transition({
        omegaRunId: indexRunId,
        toStatus: "waiting_approval",
        eventType: "approval_requested",
        omegaStatus: runOutput.status,
        currentStage: waitingStep?.nodeId ?? APPROVAL_NODE_ID,
        approvalId: workflowApprovalId(workflow),
        eventMessage: "Human approval required before push",
        eventDedupeKey: `approval_requested:${indexRunId}`,
        now,
        requireInstanceId: input.instanceId ?? null,
        eventMetadata: {
          nodeId: waitingStep?.nodeId ?? APPROVAL_NODE_ID,
          approvalId: workflowApprovalId(workflow),
        },
      });
    });
    return;
  }

  withOrchestrationIndex(repo, "record push outcome", () => {
    recordPushOutcome(repo, indexRunId, runOutput.steps);
  });

  const toStatus = terminalRunState(runOutput.status);
  const failed = toStatus === "failed";
  const pushStep = [...runOutput.steps].reverse().find((step) => step.nodeId === PUSH_NODE_ID);
  const lastStage = [...runOutput.steps]
    .reverse()
    .find((step) => step.status === "succeeded" || step.status === "failed");
  const resolvedStage =
    pushStep && (pushStep.status === "succeeded" || pushStep.status === "failed")
      ? PUSH_NODE_ID
      : lastStage?.nodeId === "final" && pushStep?.status === "succeeded"
        ? PUSH_NODE_ID
        : (lastStage?.nodeId ?? null);

  withOrchestrationIndex(repo, "record terminal workflow state", () => {
    repo.transition({
      omegaRunId: indexRunId,
      toStatus,
      eventType: failed ? "workflow_failed" : "workflow_completed",
      omegaStatus: runOutput.status,
      currentStage: resolvedStage,
      completedAt: runOutput.endedAt || now,
      errorMessage: failed ? failedStepMessage(runOutput) : null,
      errorCode: asSmallString(runOutput.refusal?.code),
      eventMessage: failed ? "Workflow ended in failure" : "Workflow completed",
      now,
      requireInstanceId: input.instanceId ?? null,
      resultOmegaRunId: input.resultOmegaRunId ?? (runOutput.id === indexRunId ? null : runOutput.id),
      resumedFromRunId: input.resumedFromRunId ?? null,
      eventDedupeKey: `terminal:${indexRunId}:${runOutput.id}:${toStatus}`,
      eventMetadata: {
        status: runOutput.status,
        refusalCode: asSmallString(runOutput.refusal?.code),
        resultRunId: runOutput.id === indexRunId ? null : runOutput.id,
      },
    });
  });
}

function recordResumeFailure(input: {
  repo: OrchestrationRunsRepository | null;
  runId: string;
  error: unknown;
  stage?: string;
  errorCode: string;
  approvalDecision?: "approved" | "rejected" | null;
  now?: string;
  instanceId?: string;
}): void {
  withOrchestrationIndex(input.repo, "record resume failure", () => {
    const repo = input.repo!;
    const current = repo.findByOmegaRunId(input.runId);
    if (!current) {
      return;
    }
    const message = input.error instanceof Error ? input.error.message : String(input.error);
    if (
      current.status === "queued" ||
      current.status === "running" ||
      current.status === "waiting_approval" ||
      current.status === "interrupted"
    ) {
      repo.transitionIf({
        omegaRunId: input.runId,
        expectedStatus: current.status,
        toStatus: "failed",
        eventType: "workflow_failed",
        omegaStatus: "failed",
        currentStage: input.stage ?? APPROVAL_NODE_ID,
        approvalDecision: input.approvalDecision ?? null,
        errorCode: input.errorCode,
        errorMessage: message,
        completedAt: input.now ?? new Date().toISOString(),
        now: input.now,
        requireInstanceId: input.instanceId ?? null,
        eventDedupeKey: `resume-failed:${input.runId}:${input.errorCode}`,
        eventMessage: "Resume attempt failed",
        eventMetadata: { errorCode: input.errorCode },
      });
      return;
    }

    repo.recordEvent({
      omegaRunId: input.runId,
      eventType: "workflow_failed",
      currentStage: input.stage ?? APPROVAL_NODE_ID,
      approvalDecision: input.approvalDecision ?? null,
      eventMessage: "Resume attempt failed after terminal state",
      eventMetadata: { errorCode: input.errorCode },
    });
  });
}

export async function runPrNightwatchWorkflow(
  options: RunOmegaWorkflowOptions
): Promise<RunOmegaWorkflowResult> {
  if (!Number.isSafeInteger(options.prNumber) || options.prNumber <= 0) {
    throw new Error("Invalid prNumber: expected a positive integer");
  }
  const findingIndex = options.findingIndex ?? 0;
  if (!Number.isSafeInteger(findingIndex) || findingIndex < 0) {
    throw new Error("Invalid findingIndex: expected a non-negative integer");
  }

  const {
    AgentWorkflowRunner,
    FileWorkflowRunStore,
    InMemoryMemoryStore,
    InMemoryTraceSink,
    OmegaRuntime,
    ProviderRegistry,
    ToolRegistry,
  } = await import("@future-agi/omega-core");

  const workflow = loadWorkflowDefinition(options.workflowPath);
  const tools = new ToolRegistry();
  for (const t of await createPrNightwatchTools({
    baseUrl: options.baseUrl,
    fetchImpl: options.fetchImpl,
  })) {
    tools.register(t);
  }

  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry(),
    memory: new InMemoryMemoryStore(),
    trace: new InMemoryTraceSink(),
    tools,
  });

  const runStorePath =
    options.runStorePath === undefined
      ? path.resolve(process.cwd(), ".omega/workflow-runs.json")
      : options.runStorePath;

  const runner = new AgentWorkflowRunner({
    runtime,
    journal: false,
  });
  const orchestrationIndex = resolveOrchestrationIndex(options.db);
  const config = loadConfig();
  const clock = options.clock ?? systemClock;
  const instanceId = options.instanceId ?? createInstanceId();
  const heartbeatMs = options.heartbeatMs ?? config.recoveryHeartbeatMs;
  const leaseMs = options.leaseMs ?? config.recoveryLeaseMs;
  const startedAt = clock.now();
  const ownership = executionOwnershipAt(startedAt, instanceId, leaseMs);
  const provisionalRunId = createProvisionalRunId(instanceId);

  let indexed = false;
  withOrchestrationIndex(orchestrationIndex, "index workflow start", () => {
    const repo = orchestrationIndex!;
    repo.createIfMissing({
      omegaRunId: provisionalRunId,
      workflowId: workflow.id,
      prNumber: options.prNumber,
      findingIndex,
      runStorePath,
      status: "queued",
      now: startedAt,
      eventType: "workflow_started",
      eventDedupeKey: `workflow_started:${provisionalRunId}`,
      eventMessage: "Workflow queued before execution",
      eventMetadata: {
        source: "omega-cli",
        provisional: true,
        prNumber: options.prNumber,
        findingIndex,
      },
      instanceId,
      idempotencyKey: `initial:${options.prNumber}:${findingIndex}:${startedAt}`,
    });
    const started = repo.transitionIf({
      omegaRunId: provisionalRunId,
      expectedStatus: "queued",
      toStatus: "running",
      eventType: "workflow_started",
      now: startedAt,
      eventDedupeKey: `workflow_started:${provisionalRunId}`,
      omegaStatus: "running",
      ...ownership,
      eventMessage: "Workflow execution started",
    });
    indexed = started.ok;
  });

  const heartbeat = new ExecutionLeaseController({
    repo: orchestrationIndex,
    instanceId,
    clock,
    heartbeatMs,
    leaseMs,
    scheduleHeartbeat: options.scheduleHeartbeat,
    onError: (error) => logOrchestrationIndexError("renew execution lease", error),
  });
  if (indexed) {
    heartbeat.start(provisionalRunId);
  }

  const workflowInput = {
    input: {
      prNumber: options.prNumber,
      findingIndex,
    } as JsonObject,
    actor: "omega-cli",
    source: "pr-nightwatch",
  };

  let runOutput: AgentWorkflowRunOutput;
  try {
    runOutput = await runner.run(workflow, workflowInput);

    if (runStorePath) {
      const store = new FileWorkflowRunStore(runStorePath);
      await store.save({
        workflow,
        input: workflowInput,
        run: runOutput,
        metadata: {
          source: "pr-nightwatch",
          prNumber: options.prNumber,
          findingIndex,
        },
      });
    }

    if (indexed && orchestrationIndex && isProvisionalRunId(provisionalRunId)) {
      withOrchestrationIndex(orchestrationIndex, "link workflow run id", () => {
        orchestrationIndex!.rekeyProvisionalRunId(provisionalRunId, runOutput.id, {
          now: clock.now(),
        });
      });
    }
  } catch (error) {
    heartbeat.stop();
    markExecutionFailure({
      repo: orchestrationIndex,
      runId: provisionalRunId,
      error,
      errorCode: "initial_run_failed",
      now: clock.now(),
      instanceId,
    });
    throw error;
  }

  heartbeat.stop();
  recordRunOutcome({
    repo: orchestrationIndex,
    indexRunId: runOutput.id,
    workflow,
    runOutput,
    prNumber: options.prNumber,
    findingIndex,
    runStorePath: runStorePath || null,
    now: clock.now(),
    instanceId,
  });

  return {
    runId: runOutput.id,
    workflowId: runOutput.workflowId,
    status: runOutput.status,
    output: runOutput.output,
    runStorePath: runStorePath || null,
    steps: runOutput.steps,
  };
}

export interface ResumeOmegaWorkflowOptions {
  runId: string;
  approved: boolean;
  approvalId?: string;
  approvedBy?: string;
  reason?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  runStorePath?: string;
  workflowPath?: string;
  db?: Database.Database;
  clock?: Clock;
  instanceId?: string;
  heartbeatMs?: number;
  leaseMs?: number;
  scheduleHeartbeat?: boolean;
  remoteHeadReader?: RemoteHeadReader;
}

export async function resumePrNightwatchWorkflow(
  options: ResumeOmegaWorkflowOptions
): Promise<RunOmegaWorkflowResult> {
  if (!options.runId || !options.runId.trim()) {
    throw new Error("Invalid runId: expected a non-empty Omega run ID");
  }
  const orchestrationIndex = resolveOrchestrationIndex(options.db);
  const config = loadConfig();
  const clock = options.clock ?? systemClock;
  const instanceId = options.instanceId ?? createInstanceId();
  const heartbeatMs = options.heartbeatMs ?? config.recoveryHeartbeatMs;
  const leaseMs = options.leaseMs ?? config.recoveryLeaseMs;
  const startedAt = clock.now();
  const ownership = executionOwnershipAt(startedAt, instanceId, leaseMs);
  let previousContinuationId: string | null = null;
  let resumeStartError: unknown = null;

  const {
    AgentWorkflowRunner,
    FileWorkflowRunStore,
    InMemoryMemoryStore,
    InMemoryTraceSink,
    OmegaRuntime,
    ProviderRegistry,
    ToolRegistry,
    checkpointApprovalBindings,
    workflowRunCheckpoint,
  } = await import("@future-agi/omega-core");

  const runStorePath =
    options.runStorePath ?? path.resolve(process.cwd(), ".omega/workflow-runs.json");
  const store = new FileWorkflowRunStore(runStorePath);
  const storedRun = await store.get(options.runId);
  if (!storedRun) {
    throw new Error(`Omega workflow run '${options.runId}' was not found in ${runStorePath}`);
  }

  const checkpoint = workflowRunCheckpoint(storedRun, "latest");
  const bindings = checkpointApprovalBindings(options.runId, checkpoint);
  const approvalId =
    options.approvalId?.trim() ||
    bindings[0]?.approvalId ||
    "github-push-approval";

  const rawInput =
    typeof storedRun.input?.input === "object" &&
    storedRun.input.input !== null &&
    !Array.isArray(storedRun.input.input)
      ? (storedRun.input.input as Record<string, unknown>)
      : {};
  const prNumber =
    typeof rawInput.prNumber === "number" ? rawInput.prNumber : undefined;

  // Enforce backend eligibility & idempotency before mutating push_approvals or resuming Omega.
  if (orchestrationIndex) {
    const existingRun = orchestrationIndex.findByOmegaRunId(options.runId);
    if (existingRun) {
      if (existingRun.status === "succeeded") {
        throw new ConflictError(
          `Workflow run '${options.runId}' has already completed; duplicate approval or push is not allowed.`,
          { code: "WORKFLOW_ALREADY_COMPLETED" }
        );
      }
      if (existingRun.status === "failed" || existingRun.status === "stale") {
        throw new ConflictError(
          `Workflow run '${options.runId}' is in terminal state '${existingRun.status}' and cannot be approved or pushed.`,
          { code: "WORKFLOW_NOT_AWAITING_APPROVAL" }
        );
      }
      if (existingRun.status === "running") {
        const leaseIsFresh =
          Boolean(existingRun.instanceId) &&
          Boolean(existingRun.leaseExpiresAt) &&
          Date.parse(existingRun.leaseExpiresAt!) > Date.parse(startedAt);
        if (leaseIsFresh) {
          throw new ConflictError(
            `Omega run '${options.runId}' is already being resumed by another instance`,
            { code: "RESUME_ALREADY_RUNNING" }
          );
        }
      }
      if (
        existingRun.status === "waiting_approval" &&
        existingRun.approvalDecision !== null
      ) {
        throw new ConflictError(
          `Approval decision ('${existingRun.approvalDecision}') was already recorded for run '${options.runId}'.`,
          { code: "APPROVAL_ALREADY_DECIDED" }
        );
      }
    }
  }

  let auditDb: Database.Database | null = options.db ?? null;
  if (!auditDb) {
    try {
      auditDb = getDb(config.databasePath);
    } catch {
      auditDb = null;
    }
  }

  if (auditDb) {
    const pushRecordsRepo = new PushRecordsRepository(auditDb);
    const existingPushed = pushRecordsRepo
      .listExecutionsByOmegaRunId(options.runId)
      .find((exec) => exec.status === "pushed");
    if (existingPushed) {
      if (orchestrationIndex) {
        const current = orchestrationIndex.findByOmegaRunId(options.runId);
        if (
          current &&
          current.status !== "succeeded" &&
          current.status !== "failed" &&
          current.status !== "stale"
        ) {
          orchestrationIndex.transitionIf({
            omegaRunId: options.runId,
            expectedStatus: current.status,
            toStatus: "succeeded",
            eventType: "push_completed",
            omegaStatus: "succeeded",
            currentStage: PUSH_NODE_ID,
            approvalDecision: "approved",
            completedAt: existingPushed.createdAt,
            now: startedAt,
            eventDedupeKey: `reconcile-pushed:${options.runId}:${existingPushed.id}`,
            eventMessage: "Reconciled run state from existing pushed execution",
            eventMetadata: {
              executionRecordId: existingPushed.id,
              pushedCommitSha: existingPushed.pushedCommitSha,
            },
          });
        }
      }
      throw new ConflictError(
        `Fix for run '${options.runId}' has already been pushed (commit ${existingPushed.pushedCommitSha ?? "unknown"}). Duplicate approval/push is rejected.`,
        { code: "ALREADY_PUSHED" }
      );
    }

    const existingApproval = pushRecordsRepo.findApprovalByRunAndId(
      options.runId,
      approvalId
    );
    const existingRun = orchestrationIndex?.findByOmegaRunId(options.runId) ?? null;
    if (existingApproval && existingRun?.status !== "interrupted") {
      if (existingApproval.decision === "rejected") {
        throw new ConflictError(
          `Approval for run '${options.runId}' was already rejected.`,
          { code: "APPROVAL_ALREADY_REJECTED" }
        );
      }
      if (existingApproval.decision === "approved") {
        throw new ConflictError(
          `Approval for run '${options.runId}' was already submitted.`,
          { code: "APPROVAL_ALREADY_DECIDED" }
        );
      }
    }
  }

  if (storedRun.status !== "waiting") {
    throw new ConflictError(
      `Omega workflow run '${options.runId}' is '${storedRun.status}' and is not awaiting approval.`,
      { code: "OMEGA_RUN_NOT_WAITING" }
    );
  }

  withOrchestrationIndex(orchestrationIndex, "index existing Omega run", () => {
    orchestrationIndex!.createIfMissing({
      omegaRunId: options.runId,
      workflowId: storedRun.workflowId,
      prNumber: prNumber ?? null,
      findingIndex:
        typeof rawInput.findingIndex === "number" && Number.isSafeInteger(rawInput.findingIndex)
          ? rawInput.findingIndex
          : null,
      status: "waiting_approval",
      omegaStatus: storedRun.status,
      runStorePath,
      startedAt: storedRun.startedAt,
      eventType: "workflow_started",
      eventMessage: "Indexed existing Omega run for resume",
      eventDedupeKey: `workflow_started:${options.runId}`,
      now: startedAt,
      eventMetadata: { prNumber: prNumber ?? null, approvalId },
    });
  });

  withOrchestrationIndex(orchestrationIndex, "record approval decision", () => {
    orchestrationIndex!.recordEvent({
      omegaRunId: options.runId,
      eventType: options.approved ? "approval_granted" : "approval_rejected",
      approvalDecision: options.approved ? "approved" : "rejected",
      currentStage: APPROVAL_NODE_ID,
      eventMessage: options.approved
        ? "Human approved workflow resume"
        : "Human rejected workflow resume",
      now: startedAt,
      dedupeKey: `approval:${options.runId}:${options.approved ? "approved" : "rejected"}:${options.approvedBy ?? ""}`,
      eventMetadata: {
        approvalId,
        approvedBy: options.approvedBy ?? null,
        reason: options.reason ?? null,
      },
    });
  });

  try {
    if (prNumber === undefined) {
      if (options.approved) {
        throw new Error(
          `Cannot approve Omega run '${options.runId}': workflow input is missing prNumber.`
        );
      }
    } else {
      const bindingResult = extractWorkflowApprovalBinding(
        storedRun.run.steps,
        prNumber
      );
      if (options.approved && !bindingResult.ok) {
        const detail =
          bindingResult.mismatch ??
          `missing required workflow binding fields (${bindingResult.missing.join(", ")})`;
        throw new Error(
          `Cannot approve Omega run '${options.runId}' for PR #${prNumber}: ${detail}`
        );
      }

      if (bindingResult.ok) {
        assertResumeEvidencePassed(storedRun.run.steps);
        await assertRemoteHeadUnchanged(options.remoteHeadReader, {
          prNumber,
          workspaceId: bindingResult.binding.workspaceId,
          headBranch: bindingResult.binding.headBranch,
          baseBranch: bindingResult.binding.baseBranch,
          originalHeadSha: bindingResult.binding.headSha,
        });
      }

      try {
        const db = options.db ?? getDb(loadConfig().databasePath);
        const prsRepo = new PullRequestsRepository(db);
        const prRecord = prsRepo.findByPrNumber(prNumber);
        if (options.approved && prRecord && prRecord.state !== "open") {
          throw new ConflictError(
            `Cannot approve Omega run '${options.runId}': PR #${prNumber} is '${prRecord.state}', not open.`,
            { code: "PR_NOT_OPEN" }
          );
        }
        if (prRecord) {
          const pushRecordsRepo = new PushRecordsRepository(db);
          pushRecordsRepo.recordApproval({
            omegaRunId: options.runId,
            approvalId,
            prNumber,
            workspaceId: bindingResult.ok ? bindingResult.binding.workspaceId : null,
            headBranch: bindingResult.ok ? bindingResult.binding.headBranch : null,
            baseBranch: bindingResult.ok ? bindingResult.binding.baseBranch : null,
            headSha: bindingResult.ok ? bindingResult.binding.headSha : null,
            decision: options.approved ? "approved" : "rejected",
            approvedBy: options.approvedBy ?? null,
            reason: options.reason ?? null,
          });
        }
      } catch {
        // Non-fatal if DB is unavailable in isolated workflow-only test runs
      }
    }
  } catch (error) {
    recordResumeFailure({
      repo: orchestrationIndex,
      runId: options.runId,
      error,
      stage: APPROVAL_NODE_ID,
      errorCode: "approval_validation_failed",
      approvalDecision: options.approved ? "approved" : "rejected",
      now: clock.now(),
      instanceId,
    });
    throw error;
  }

  const workflow = loadWorkflowDefinition(options.workflowPath);
  const tools = new ToolRegistry();
  for (const t of await createPrNightwatchTools({
    baseUrl: options.baseUrl,
    fetchImpl: options.fetchImpl,
  })) {
    tools.register(t);
  }

  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry(),
    memory: new InMemoryMemoryStore(),
    trace: new InMemoryTraceSink(),
    tools,
  });

  const runner = new AgentWorkflowRunner({
    runtime,
    journal: false,
  });

  let resumeStarted = false;
  withOrchestrationIndex(orchestrationIndex, "record resume start", () => {
    const repo = orchestrationIndex!;
    const current = repo.findByOmegaRunId(options.runId);
    if (!current) {
      return;
    }
    previousContinuationId = current.resultOmegaRunId;

    let expectedStatus = current.status;
    if (current.status === "running") {
      const leaseIsFresh =
        Boolean(current.instanceId) &&
        Boolean(current.leaseExpiresAt) &&
        Date.parse(current.leaseExpiresAt!) > Date.parse(startedAt);
      if (leaseIsFresh) {
        resumeStartError = new ConflictError(
          `Omega run '${options.runId}' is already being resumed by another instance`,
          { code: "RESUME_ALREADY_RUNNING" }
        );
        return;
      }
      const interrupted = repo.transitionIf({
        omegaRunId: options.runId,
        expectedStatus: "running",
        toStatus: "interrupted",
        eventType: "workflow_interrupted",
        eventDedupeKey: `resume-interrupted:${options.runId}:${current.leaseExpiresAt ?? "none"}`,
        now: startedAt,
        eventMessage: "Expired resume ownership superseded before manual resume",
        eventMetadata: { previousInstanceId: current.instanceId },
      });
      if (!interrupted.ok) {
        resumeStartError = new Error(
          `Could not supersede stale resume ownership for '${options.runId}': ${interrupted.reason}`
        );
        return;
      }
      expectedStatus = "interrupted";
    }

    const started = repo.transitionIf({
      omegaRunId: options.runId,
      expectedStatus,
      toStatus: "running",
      eventType: "workflow_resumed",
      omegaStatus: "running",
      currentStage: APPROVAL_NODE_ID,
      approvalId,
      approvalDecision: options.approved ? "approved" : "rejected",
      completedAt: null,
      clearCompletedAt: true,
      now: startedAt,
      eventDedupeKey: `workflow_resumed:${options.runId}:${approvalId}:${options.approved ? "approved" : "rejected"}`,
      eventMessage: "Resuming Omega workflow",
      eventMetadata: { approvalId },
      ...ownership,
    });
    if (!started.ok) {
      resumeStartError = new Error(
        `Could not start resume for '${options.runId}': ${started.reason}`
      );
      return;
    }
    resumeStarted = started.ok;
  });

  if (resumeStartError) {
    throw resumeStartError;
  }

  const heartbeat = new ExecutionLeaseController({
    repo: orchestrationIndex,
    instanceId,
    clock,
    heartbeatMs,
    leaseMs,
    scheduleHeartbeat: options.scheduleHeartbeat,
    onError: (error) => logOrchestrationIndexError("renew execution lease", error),
  });
  if (resumeStarted) {
    heartbeat.start(options.runId);
  }

  const approvalPayload: Record<string, unknown> = {
    approved: options.approved,
  };
  if (options.approvedBy) {
    approvalPayload.approvedBy = options.approvedBy;
  }
  if (options.reason) {
    approvalPayload.reason = options.reason;
  }

  const resumeInput = {
    ...storedRun.input,
    metadata: {
      ...(storedRun.input.metadata ?? {}),
      omegaRunId: options.runId,
      workflowApprovals: {
        [approvalId]: approvalPayload as JsonObject,
      },
    } as JsonObject,
  };

  let runOutput: AgentWorkflowRunOutput;
  try {
    runOutput = await runner.resume(workflow, resumeInput, {
      checkpoint,
      previousSteps: storedRun.run.steps,
      previousCheckpoints: storedRun.run.checkpoints,
      runId: options.runId,
    });

    await store.save({
      workflow,
      input: resumeInput,
      run: runOutput,
      metadata: {
        source: "pr-nightwatch",
        omegaRunId: options.runId,
        resumedFromRunId: previousContinuationId ?? options.runId,
        approvalId,
        decision: options.approved ? "approved" : "rejected",
      },
    });
  } catch (error) {
    recordResumeFailure({
      repo: orchestrationIndex,
      runId: options.runId,
      error,
      stage: PUSH_NODE_ID,
      errorCode: "resume_failed",
      approvalDecision: options.approved ? "approved" : "rejected",
      now: clock.now(),
      instanceId,
    });
    throw error;
  } finally {
    heartbeat.stop();
  }

  recordRunOutcome({
    repo: orchestrationIndex,
    indexRunId: options.runId,
    workflow,
    runOutput,
    prNumber: prNumber ?? null,
    findingIndex:
      typeof rawInput.findingIndex === "number" && Number.isSafeInteger(rawInput.findingIndex)
        ? rawInput.findingIndex
        : null,
    runStorePath,
    now: clock.now(),
    instanceId,
    resultOmegaRunId: runOutput.id === options.runId ? null : runOutput.id,
    resumedFromRunId:
      previousContinuationId ?? (runOutput.id === options.runId ? null : options.runId),
  });

  return {
    runId: runOutput.id,
    workflowId: runOutput.workflowId,
    status: runOutput.status,
    output: runOutput.output,
    runStorePath,
    steps: runOutput.steps,
  };
}

function parseCliArgs(argv: string[]):
  | { mode: "run"; prNumber: number; findingIndex: number; baseUrl?: string }
  | {
      mode: "resume";
      runId: string;
      approved: boolean;
      approvalId?: string;
      approvedBy?: string;
      reason?: string;
      baseUrl?: string;
    } {
  let prNumber: number | undefined;
  let findingIndex = 0;
  let baseUrl: string | undefined;
  let resumeRunId: string | undefined;
  let approved: boolean | undefined;
  let approvalId: string | undefined;
  let approvedBy: string | undefined;
  let reason: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--pr" || arg === "--pr-number") && argv[i + 1]) {
      prNumber = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--finding-index" && argv[i + 1]) {
      findingIndex = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--base-url" && argv[i + 1]) {
      baseUrl = argv[i + 1];
      i += 1;
    } else if (arg === "--resume" && argv[i + 1]) {
      resumeRunId = argv[i + 1];
      i += 1;
    } else if (arg === "--approve") {
      approved = true;
    } else if (arg === "--reject") {
      approved = false;
    } else if (arg === "--approval-id" && argv[i + 1]) {
      approvalId = argv[i + 1];
      i += 1;
    } else if (arg === "--approved-by" && argv[i + 1]) {
      approvedBy = argv[i + 1];
      i += 1;
    } else if (arg === "--reason" && argv[i + 1]) {
      reason = argv[i + 1];
      i += 1;
    } else if (/^\d+$/.test(arg) && prNumber === undefined) {
      prNumber = Number(arg);
    }
  }

  if (resumeRunId) {
    if (approved === undefined) {
      throw new Error(
        "Usage: npm run omega:run -- --resume <runId> (--approve | --reject) [--approved-by <name>] [--reason <text>]"
      );
    }
    return {
      mode: "resume",
      runId: resumeRunId,
      approved,
      approvalId,
      approvedBy,
      reason,
      baseUrl,
    };
  }

  if (prNumber === undefined || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(
      "Usage: npm run omega:run -- --pr <prNumber> [--finding-index <index>] [--base-url <url>]"
    );
  }

  return { mode: "run", prNumber, findingIndex, baseUrl };
}

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  const cli = parseCliArgs(process.argv.slice(2));
  let db: Database.Database | undefined;
  try {
    db = getDb(loadConfig().databasePath);
  } catch (error) {
    logOrchestrationIndexError("open database for run index", error);
  }
  const config = loadConfig();
  const remoteHeadReader = createRemoteHeadReader(config);
  const promise =
    cli.mode === "resume"
      ? resumePrNightwatchWorkflow({ ...cli, db, remoteHeadReader })
      : runPrNightwatchWorkflow({ ...cli, db });

  promise
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (result.status !== "succeeded" && result.status !== "waiting") {
        process.exitCode = 1;
      }
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
