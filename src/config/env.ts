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
  };
}
