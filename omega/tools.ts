import type { JsonObject } from "@future-agi/omega-core";

export type FetchLike = typeof fetch;

export interface HttpToolOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

export function resolveBaseUrl(override?: string): string {
  const raw =
    override ?? process.env.PR_NIGHTWATCH_BASE_URL ?? "http://localhost:3000";
  return raw.trim().replace(/\/+$/, "");
}

async function postAgentEndpoint(
  path: string,
  payload: Record<string, unknown>,
  options: HttpToolOptions
): Promise<JsonObject> {
  const baseUrl = resolveBaseUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${baseUrl}${path}`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`HTTP request to ${url} failed: ${reason}`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error(
      `Agent endpoint ${path} returned non-JSON response (HTTP ${response.status})`
    );
  }

  if (!response.ok) {
    const errObj =
      typeof data === "object" && data !== null && "error" in data
        ? (data as { error?: { code?: string; message?: string } }).error
        : undefined;
    const detail = errObj?.message
      ? `${errObj.code ?? "ERROR"}: ${errObj.message}`
      : `HTTP ${response.status}`;
    throw new Error(`Agent endpoint ${path} failed (${response.status}): ${detail}`);
  }

  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error(`Agent endpoint ${path} returned an invalid JSON payload`);
  }

  const record = data as JsonObject;
  if (record.status === "failed") {
    throw new Error(`Agent endpoint ${path} reported status 'failed'`);
  }

  return record;
}

export async function createPrNightwatchTools(options: HttpToolOptions = {}) {
  const { jsonObjectSchema, tool } = await import("@future-agi/omega-core");
  const runPrMonitor = tool({
    name: "run_pr_monitor",
    description:
      "Trigger PR Monitor Agent (POST /api/agents/pr-monitor/run) to sync PRs and inspect CI status.",
    inputSchema: jsonObjectSchema(
      {
        prNumber: {
          type: "integer",
          minimum: 1,
          description: "Optional PR number to scope monitoring",
        },
      },
      { additionalProperties: false }
    ),
    async execute(input) {
      const payload =
        typeof input.prNumber === "number" ? { prNumber: input.prNumber } : {};
      return postAgentEndpoint("/api/agents/pr-monitor/run", payload, options);
    },
  });

  const runFailureInvestigator = tool({
    name: "run_failure_investigator",
    description:
      "Trigger Failure Investigator Agent (POST /api/agents/failure-investigator/run) for a PR.",
    inputSchema: jsonObjectSchema(
      {
        prNumber: {
          type: "integer",
          minimum: 1,
          description: "Pull request number to investigate",
        },
      },
      { required: ["prNumber"], additionalProperties: false }
    ),
    async execute(input) {
      return postAgentEndpoint(
        "/api/agents/failure-investigator/run",
        { prNumber: input.prNumber },
        options
      );
    },
  });

  const runCodingWorker = tool({
    name: "run_coding_worker",
    description:
      "Trigger Coding Worker Agent / Tirion (POST /api/agents/coding-worker/run) for a persisted finding.",
    inputSchema: jsonObjectSchema(
      {
        prNumber: {
          type: "integer",
          minimum: 1,
          description: "Pull request number",
        },
        findingIndex: {
          type: "integer",
          minimum: 0,
          description: "Index of the finding in the investigation report",
        },
      },
      { required: ["prNumber"], additionalProperties: false }
    ),
    async execute(input) {
      const findingIndex =
        typeof input.findingIndex === "number" ? input.findingIndex : 0;
      const result = await postAgentEndpoint(
        "/api/agents/coding-worker/run",
        {
          prNumber: input.prNumber,
          findingIndex,
        },
        options
      );
      if (result.status !== "completed") {
        throw new Error(
          `Coding Worker did not complete successfully (status: ${String(result.status)})`
        );
      }
      return result;
    },
  });

  const runVerification = tool({
    name: "run_verification",
    description:
      "Trigger Verification Agent (POST /api/agents/verification/run) for a Coding Worker workspace.",
    inputSchema: jsonObjectSchema(
      {
        prNumber: {
          type: "integer",
          minimum: 1,
          description: "Pull request number",
        },
        workspaceId: {
          type: "string",
          minLength: 1,
          description: "Isolated workspace ID returned by Coding Worker",
        },
      },
      { required: ["prNumber", "workspaceId"], additionalProperties: false }
    ),
    async execute(input) {
      return postAgentEndpoint(
        "/api/agents/verification/run",
        {
          prNumber: input.prNumber,
          workspaceId: input.workspaceId,
        },
        options
      );
    },
  });

  const runSonarQubeGate = tool({
    name: "run_sonarqube_gate",
    description:
      "Evaluate SonarQube Quality Gate check (POST /api/agents/quality-gate/run) for the current PR head SHA.",
    inputSchema: jsonObjectSchema(
      {
        prNumber: {
          type: "integer",
          minimum: 1,
          description: "Pull request number",
        },
        expectedHeadSha: {
          type: "string",
          description: "Expected PR head SHA from PR Monitor",
        },
      },
      { required: ["prNumber"], additionalProperties: false }
    ),
    async execute(input) {
      const payload: Record<string, unknown> = {
        prNumber: input.prNumber,
      };
      if (
        typeof input.expectedHeadSha === "string" &&
        input.expectedHeadSha.trim().length > 0 &&
        !input.expectedHeadSha.includes("{{")
      ) {
        payload.expectedHeadSha = input.expectedHeadSha.trim();
      }
      return postAgentEndpoint(
        "/api/agents/quality-gate/run",
        payload,
        options
      );
    },
  });

  const runGitHubPush = tool({
    name: "run_github_push",
    description:
      "Trigger GitHub Push Agent (POST /api/agents/github-push/run) after verification, Quality Gate, and Omega approval.",
    inputSchema: jsonObjectSchema(
      {
        prNumber: {
          type: "integer",
          minimum: 1,
          description: "Pull request number",
        },
        workspaceId: {
          type: "string",
          minLength: 1,
          description: "Verified Coding Worker workspace ID",
        },
        omegaRunId: {
          type: "string",
          description: "Omega workflow run ID carrying the authoritative approval",
        },
        approvalId: {
          type: "string",
          description: "Omega approval node/gate ID",
        },
        commitMessage: {
          type: "string",
          description: "Optional commit message",
        },
      },
      { required: ["prNumber", "workspaceId"], additionalProperties: false }
    ),
    async execute(input, context) {
      const payload: Record<string, unknown> = {
        prNumber: input.prNumber,
        workspaceId: input.workspaceId,
      };
      const meta =
        context &&
        typeof context === "object" &&
        "metadata" in context &&
        typeof context.metadata === "object" &&
        context.metadata !== null
          ? (context.metadata as Record<string, unknown>)
          : undefined;
      const omegaRunId =
        typeof input.omegaRunId === "string" &&
        input.omegaRunId.trim().length > 0 &&
        !input.omegaRunId.includes("{{")
          ? input.omegaRunId.trim()
          : typeof meta?.omegaRunId === "string"
            ? meta.omegaRunId.trim()
            : undefined;
      if (omegaRunId) {
        payload.omegaRunId = omegaRunId;
      }
      if (
        typeof input.approvalId === "string" &&
        input.approvalId.trim().length > 0 &&
        !input.approvalId.includes("{{")
      ) {
        payload.approvalId = input.approvalId.trim();
      }
      if (
        typeof input.commitMessage === "string" &&
        input.commitMessage.trim().length > 0
      ) {
        payload.commitMessage = input.commitMessage.trim();
      }
      return postAgentEndpoint(
        "/api/agents/github-push/run",
        payload,
        options
      );
    },
  });

  return [
    runPrMonitor,
    runFailureInvestigator,
    runCodingWorker,
    runVerification,
    runSonarQubeGate,
    runGitHubPush,
  ];
}
