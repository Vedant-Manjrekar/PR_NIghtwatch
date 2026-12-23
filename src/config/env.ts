import path from "node:path";
import { z } from "zod";

const optionalNonEmptyString = z
  .string()
  .optional()
  .transform((val) => {
    const trimmed = val?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  });

const envSchema = z.object({
  GITHUB_TOKEN: optionalNonEmptyString,
  GITHUB_OWNER: z.string().trim().min(1).default("Vedant-Manjrekar"),
  GITHUB_REPO: z.string().trim().min(1).default("Task_Flow_API"),
  GITHUB_API_BASE_URL: z
    .string()
    .trim()
    .url()
    .default("https://api.github.com")
    .transform((val) => val.replace(/\/+$/, "")),
  DATABASE_PATH: z.string().trim().min(1).default("./data/pr_nightwatch.db"),
  MAX_LOG_ZIP_BYTES: z.coerce.number().int().positive().default(10 * 1024 * 1024),
  MAX_EXTRACTED_LOG_BYTES: z.coerce.number().int().positive().default(512 * 1024),
  MAX_LOG_FILE_BYTES: z.coerce.number().int().positive().default(256 * 1024),
  MAX_DIFF_BYTES: z.coerce.number().int().positive().default(200 * 1024),
  MAX_FILE_PATCH_BYTES: z.coerce.number().int().positive().default(32 * 1024),
  MAX_INVESTIGATION_LOG_BYTES: z.coerce.number().int().positive().default(120 * 1024),
  GITHUB_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  AI_PROVIDER: optionalNonEmptyString.pipe(
    z.enum(["openai", "anthropic", "gemini"]).optional()
  ),
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(45000),
  OPENAI_API_KEY: optionalNonEmptyString,
  OPENAI_MODEL: z.string().trim().min(1).default("gpt-4o-mini"),
  OPENAI_BASE_URL: z
    .string()
    .trim()
    .url()
    .default("https://api.openai.com/v1")
    .transform((val) => val.replace(/\/+$/, "")),
  ANTHROPIC_API_KEY: optionalNonEmptyString,
  ANTHROPIC_MODEL: z.string().trim().min(1).default("claude-3-5-sonnet-latest"),
  GEMINI_API_KEY: optionalNonEmptyString,
  GEMINI_MODEL: z.string().trim().min(1).default("gemini-2.5-flash"),
  TIRION_BIN: z.string().trim().min(1).default("tirion"),
  TIRION_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
  TIRION_MAX_OUTPUT_BYTES: z.coerce.number().int().positive().default(256 * 1024),
  WORKSPACES_DIR: z.string().trim().min(1).default("./data/workspaces"),
  VERIFICATION_INSTALL_TIMEOUT_MS: z.coerce.number().int().positive().default(180000),
  VERIFICATION_TEST_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
  VERIFICATION_LINT_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),
  VERIFICATION_MAX_OUTPUT_BYTES: z.coerce.number().int().positive().default(256 * 1024),
  ALLOW_AUTONOMOUS_PUSH: z
    .enum(["true", "false"])
    .optional()
    .default("false")
    .transform((val) => val === "true"),
  OMEGA_RUN_STORE_PATH: z.string().trim().min(1).default("./.omega/workflow-runs.json"),
  RECOVERY_HEARTBEAT_MS: z.coerce.number().int().positive().default(10_000),
  RECOVERY_LEASE_MS: z.coerce.number().int().positive().default(60_000),
  RECONCILIATION_LEASE_MS: z.coerce.number().int().positive().default(120_000),
  RECONCILIATION_ON_STARTUP: z
    .enum(["true", "false"])
    .optional()
    .default("true")
    .transform((val) => val === "true"),
  RECONCILIATION_MISSING_RUN_POLICY: z
    .enum(["interrupted", "stale"])
    .default("interrupted"),
  // Supervised autonomous runner (Task 6.3)
  RUNNER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(120_000),
  RUNNER_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  RUNNER_JOB_ATTEMPT_CAP: z.coerce.number().int().positive().default(2),
  RUNNER_JOB_BUDGET_MS: z.coerce.number().int().positive().default(1_800_000),
  RUNNER_JOB_LEASE_MS: z.coerce.number().int().positive().default(2_700_000),
  RUNNER_JOB_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(60_000),
  RUNNER_JOB_BACKOFF_MAX_MS: z.coerce.number().int().positive().default(900_000),
  RUNNER_MAX_JOBS_PER_CYCLE: z.coerce.number().int().positive().default(20),
  RUNNER_CYCLE_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(3),
  RUNNER_CIRCUIT_COOLDOWN_MS: z.coerce.number().int().positive().default(600_000),
  RUNNER_SHUTDOWN_DRAIN_MS: z.coerce.number().int().positive().default(30_000),
  RUNNER_GITHUB_MAX_RETRIES: z.coerce.number().int().min(0).default(3),
  RUNNER_GITHUB_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(1_000),
  RUNNER_GITHUB_BACKOFF_MAX_MS: z.coerce.number().int().positive().default(30_000),
  RUNNER_GITHUB_MAX_RATE_WAIT_MS: z.coerce.number().int().positive().default(120_000),
  RUNNER_WORKSPACE_GC_ENABLED: z
    .enum(["true", "false"])
    .optional()
    .default("true")
    .transform((val) => val === "true"),
  RUNNER_WORKSPACE_GC_TTL_MS: z.coerce.number().int().positive().default(604_800_000),
  RUNNER_WORKSPACE_GC_MAX_WORKSPACES: z.coerce.number().int().positive().default(20),
  RUNNER_LOG_FILE: z.string().trim().min(1).default("./data/logs/runner.jsonl"),
  RUNNER_LOG_MAX_BYTES: z.coerce.number().int().positive().default(10 * 1024 * 1024),
  RUNNER_LOG_MAX_FILES: z.coerce.number().int().positive().default(5),
  RUNNER_LOG_STDOUT: z
    .enum(["true", "false"])
    .optional()
    .default("true")
    .transform((val) => val === "true"),
  RUNNER_HEALTH_ENABLED: z
    .enum(["true", "false"])
    .optional()
    .default("true")
    .transform((val) => val === "true"),
  RUNNER_HEALTH_HOST: z.string().trim().min(1).default("127.0.0.1"),
  RUNNER_HEALTH_PORT: z.coerce.number().int().min(0).max(65_535).default(3117),
  RUNNER_DISK_MIN_FREE_MB: z.coerce.number().int().positive().default(250),
  RUNNER_WAL_MAX_MB: z.coerce.number().int().positive().default(64),
  // Nightly reporting
  REPORT_TIMEZONE: optionalNonEmptyString,
  REPORT_LOOKBACK_DAYS: z.coerce.number().int().min(1).max(90).default(7),
});

export type AiProviderName = "openai" | "anthropic" | "gemini";

export interface AppConfig {
  githubToken?: string;
  githubOwner: string;
  githubRepo: string;
  githubApiBaseUrl: string;
  databasePath: string;
  maxLogZipBytes: number;
  maxExtractedLogBytes: number;
  maxLogFileBytes: number;
  maxDiffBytes: number;
  maxFilePatchBytes: number;
  maxInvestigationLogBytes: number;
  githubRequestTimeoutMs: number;
  aiProvider?: AiProviderName;
  aiRequestTimeoutMs: number;
  openaiApiKey?: string;
  openaiModel: string;
  openaiBaseUrl: string;
  anthropicApiKey?: string;
  anthropicModel: string;
  geminiApiKey?: string;
  geminiModel: string;
  tirionBin: string;
  tirionTimeoutMs: number;
  tirionMaxOutputBytes: number;
  workspacesDir: string;
  verificationInstallTimeoutMs: number;
  verificationTestTimeoutMs: number;
  verificationLintTimeoutMs: number;
  verificationMaxOutputBytes: number;
  allowAutonomousPush: boolean;
  omegaRunStorePath: string;
  recoveryHeartbeatMs: number;
  recoveryLeaseMs: number;
  reconciliationLeaseMs: number;
  reconcileOnStartup: boolean;
  reconciliationMissingRunPolicy: "interrupted" | "stale";
  runnerPollIntervalMs: number;
  runnerWorkerConcurrency: number;
  runnerJobAttemptCap: number;
  runnerJobBudgetMs: number;
  runnerJobLeaseMs: number;
  runnerJobBackoffBaseMs: number;
  runnerJobBackoffMaxMs: number;
  runnerMaxJobsPerCycle: number;
  runnerCycleFailureThreshold: number;
  runnerCircuitCooldownMs: number;
  runnerShutdownDrainMs: number;
  runnerGithubMaxRetries: number;
  runnerGithubBackoffBaseMs: number;
  runnerGithubBackoffMaxMs: number;
  runnerGithubMaxRateWaitMs: number;
  runnerWorkspaceGcEnabled: boolean;
  runnerWorkspaceGcTtlMs: number;
  runnerWorkspaceGcMaxWorkspaces: number;
  runnerLogFile: string;
  runnerLogMaxBytes: number;
  runnerLogMaxFiles: number;
  runnerLogStdout: boolean;
  runnerHealthEnabled: boolean;
  runnerHealthHost: string;
  runnerHealthPort: number;
  runnerDiskMinFreeBytes: number;
  runnerWalMaxBytes: number;
  /** IANA timezone for nightly report days; defaults to the system timezone. */
  reportTimezone?: string;
  /** Completed days backfilled when nightly schedules were missed. */
  reportLookbackDays: number;
}

export function loadConfig(
  rawEnv: Record<string, string | undefined> = process.env
): AppConfig {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const data = parsed.data;
  const resolvedDbPath =
    data.DATABASE_PATH === ":memory:"
      ? ":memory:"
      : path.isAbsolute(data.DATABASE_PATH)
        ? data.DATABASE_PATH
        : path.resolve(process.cwd(), data.DATABASE_PATH);

  const resolvedWorkspacesDir = path.isAbsolute(data.WORKSPACES_DIR)
    ? data.WORKSPACES_DIR
    : path.resolve(process.cwd(), data.WORKSPACES_DIR);

  const resolvedOmegaRunStorePath = path.isAbsolute(data.OMEGA_RUN_STORE_PATH)
    ? data.OMEGA_RUN_STORE_PATH
    : path.resolve(process.cwd(), data.OMEGA_RUN_STORE_PATH);

  const resolvedRunnerLogFile = path.isAbsolute(data.RUNNER_LOG_FILE)
    ? data.RUNNER_LOG_FILE
    : path.resolve(process.cwd(), data.RUNNER_LOG_FILE);

  return {
    githubToken: data.GITHUB_TOKEN,
    githubOwner: data.GITHUB_OWNER,
    githubRepo: data.GITHUB_REPO,
    githubApiBaseUrl: data.GITHUB_API_BASE_URL,
    databasePath: resolvedDbPath,
    maxLogZipBytes: data.MAX_LOG_ZIP_BYTES,
    maxExtractedLogBytes: data.MAX_EXTRACTED_LOG_BYTES,
    maxLogFileBytes: data.MAX_LOG_FILE_BYTES,
    maxDiffBytes: data.MAX_DIFF_BYTES,
    maxFilePatchBytes: data.MAX_FILE_PATCH_BYTES,
    maxInvestigationLogBytes: data.MAX_INVESTIGATION_LOG_BYTES,
    githubRequestTimeoutMs: data.GITHUB_REQUEST_TIMEOUT_MS,
    aiProvider: data.AI_PROVIDER,
    aiRequestTimeoutMs: data.AI_REQUEST_TIMEOUT_MS,
    openaiApiKey: data.OPENAI_API_KEY,
    openaiModel: data.OPENAI_MODEL,
    openaiBaseUrl: data.OPENAI_BASE_URL,
    anthropicApiKey: data.ANTHROPIC_API_KEY,
    anthropicModel: data.ANTHROPIC_MODEL,
    geminiApiKey: data.GEMINI_API_KEY,
    geminiModel: data.GEMINI_MODEL,
    tirionBin: data.TIRION_BIN,
    tirionTimeoutMs: data.TIRION_TIMEOUT_MS,
    tirionMaxOutputBytes: data.TIRION_MAX_OUTPUT_BYTES,
    workspacesDir: resolvedWorkspacesDir,
    verificationInstallTimeoutMs: data.VERIFICATION_INSTALL_TIMEOUT_MS,
    verificationTestTimeoutMs: data.VERIFICATION_TEST_TIMEOUT_MS,
    verificationLintTimeoutMs: data.VERIFICATION_LINT_TIMEOUT_MS,
    verificationMaxOutputBytes: data.VERIFICATION_MAX_OUTPUT_BYTES,
    allowAutonomousPush: data.ALLOW_AUTONOMOUS_PUSH,
    omegaRunStorePath: resolvedOmegaRunStorePath,
    recoveryHeartbeatMs: data.RECOVERY_HEARTBEAT_MS,
    recoveryLeaseMs: data.RECOVERY_LEASE_MS,
    reconciliationLeaseMs: data.RECONCILIATION_LEASE_MS,
    reconcileOnStartup: data.RECONCILIATION_ON_STARTUP,
    reconciliationMissingRunPolicy: data.RECONCILIATION_MISSING_RUN_POLICY,
    runnerPollIntervalMs: data.RUNNER_POLL_INTERVAL_MS,
    runnerWorkerConcurrency: data.RUNNER_WORKER_CONCURRENCY,
    runnerJobAttemptCap: data.RUNNER_JOB_ATTEMPT_CAP,
    runnerJobBudgetMs: data.RUNNER_JOB_BUDGET_MS,
    runnerJobLeaseMs: data.RUNNER_JOB_LEASE_MS,
    runnerJobBackoffBaseMs: data.RUNNER_JOB_BACKOFF_BASE_MS,
    runnerJobBackoffMaxMs: data.RUNNER_JOB_BACKOFF_MAX_MS,
    runnerMaxJobsPerCycle: data.RUNNER_MAX_JOBS_PER_CYCLE,
    runnerCycleFailureThreshold: data.RUNNER_CYCLE_FAILURE_THRESHOLD,
    runnerCircuitCooldownMs: data.RUNNER_CIRCUIT_COOLDOWN_MS,
    runnerShutdownDrainMs: data.RUNNER_SHUTDOWN_DRAIN_MS,
    runnerGithubMaxRetries: data.RUNNER_GITHUB_MAX_RETRIES,
    runnerGithubBackoffBaseMs: data.RUNNER_GITHUB_BACKOFF_BASE_MS,
    runnerGithubBackoffMaxMs: data.RUNNER_GITHUB_BACKOFF_MAX_MS,
    runnerGithubMaxRateWaitMs: data.RUNNER_GITHUB_MAX_RATE_WAIT_MS,
    runnerWorkspaceGcEnabled: data.RUNNER_WORKSPACE_GC_ENABLED,
    runnerWorkspaceGcTtlMs: data.RUNNER_WORKSPACE_GC_TTL_MS,
    runnerWorkspaceGcMaxWorkspaces: data.RUNNER_WORKSPACE_GC_MAX_WORKSPACES,
    runnerLogFile: resolvedRunnerLogFile,
    runnerLogMaxBytes: data.RUNNER_LOG_MAX_BYTES,
    runnerLogMaxFiles: data.RUNNER_LOG_MAX_FILES,
    runnerLogStdout: data.RUNNER_LOG_STDOUT,
    runnerHealthEnabled: data.RUNNER_HEALTH_ENABLED,
    runnerHealthHost: data.RUNNER_HEALTH_HOST,
    runnerHealthPort: data.RUNNER_HEALTH_PORT,
    runnerDiskMinFreeBytes: data.RUNNER_DISK_MIN_FREE_MB * 1024 * 1024,
    runnerWalMaxBytes: data.RUNNER_WAL_MAX_MB * 1024 * 1024,
    reportTimezone: data.REPORT_TIMEZONE,
    reportLookbackDays: data.REPORT_LOOKBACK_DAYS,
  };
}
