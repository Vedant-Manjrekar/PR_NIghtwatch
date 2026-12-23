import { execFile } from "node:child_process";
import { loadConfig, type AppConfig } from "@/config/env";
import { WorkerExecutionError, WorkerUnavailableError } from "@/lib/errors";
import { truncateUtf8Tail } from "@/lib/text";
import type {
  TirionAdapter,
  TirionExecutionResult,
  TirionInvocationInput,
} from "./types";

const SENSITIVE_ENV_KEYS = [
  "GITHUB_TOKEN",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AI_PROVIDER",
];

export function buildSanitizedTirionEnv(
  baseEnv: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const sanitized: Record<string, string | undefined> = { ...baseEnv };
  for (const key of SENSITIVE_ENV_KEYS) {
    delete sanitized[key];
  }
  return sanitized;
}

export type TirionProcessRunner = (
  bin: string,
  args: string[],
  options: {
    cwd: string;
    timeout: number;
    maxBuffer: number;
    env: Record<string, string | undefined>;
  }
) => Promise<{ exitCode: number; stdout: string; stderr: string; killed?: boolean }>;

const defaultProcessRunner: TirionProcessRunner = (bin, args, options) => {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        env: options.env as NodeJS.ProcessEnv,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            exitCode: 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
          return;
        }

        const errWithCode = error as NodeJS.ErrnoException & {
          code?: string | number;
          killed?: boolean;
          signal?: string | null;
        };

        if (errWithCode.code === "ENOENT") {
          reject(errWithCode);
          return;
        }

        const numericCode =
          typeof errWithCode.code === "number"
            ? errWithCode.code
            : errWithCode.killed || errWithCode.signal === "SIGTERM"
              ? 143
              : 1;

        resolve({
          exitCode: numericCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? errWithCode.message ?? ""),
          killed: Boolean(errWithCode.killed),
        });
      }
    );
  });
};

interface TirionResultJsonShape {
  result?: string;
  final_message?: string;
  message?: string;
  output?: string;
  duration_ms?: number;
  session_id?: string;
}

function extractSummaryFromStdout(stdout: string, maxBytes: number): {
  summary: string;
  durationMs: number | null;
  sessionId: string | null;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { summary: "", durationMs: null, sessionId: null };
  }

  try {
    const parsed = JSON.parse(trimmed) as TirionResultJsonShape;
    const candidate =
      parsed.result ??
      parsed.final_message ??
      parsed.message ??
      parsed.output ??
      trimmed;
    return {
      summary: truncateUtf8Tail(String(candidate), maxBytes).content,
      durationMs: typeof parsed.duration_ms === "number" ? parsed.duration_ms : null,
      sessionId: typeof parsed.session_id === "string" ? parsed.session_id : null,
    };
  } catch {
    return {
      summary: truncateUtf8Tail(trimmed, maxBytes).content,
      durationMs: null,
      sessionId: null,
    };
  }
}

export class CliTirionAdapter implements TirionAdapter {
  public readonly name = "tirion" as const;
  private readonly config: AppConfig;
  private readonly runner: TirionProcessRunner;

  constructor(
    config: AppConfig = loadConfig(),
    runner: TirionProcessRunner = defaultProcessRunner
  ) {
    this.config = config;
    this.runner = runner;
  }

  async execute(input: TirionInvocationInput): Promise<TirionExecutionResult> {
    const timeoutSeconds = Math.max(1, Math.ceil(input.timeoutMs / 1000));
    const args = [
      "--cd",
      input.workspacePath,
      "--prompt",
      input.prompt,
      "--format",
      "result-json",
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "allow-and-record",
      "--ephemeral",
      "--in-process",
      "--timeout",
      String(timeoutSeconds),
      "--quiet",
    ];

    let processResult: {
      exitCode: number;
      stdout: string;
      stderr: string;
      killed?: boolean;
    };

    try {
      processResult = await this.runner(this.config.tirionBin, args, {
        cwd: input.workspacePath,
        timeout: input.timeoutMs,
        maxBuffer: Math.max(input.maxOutputBytes * 4, 1024 * 1024),
        env: buildSanitizedTirionEnv(),
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        throw new WorkerUnavailableError(
          `Tirion CLI binary '${this.config.tirionBin}' was not found in PATH`
        );
      }
      throw new WorkerExecutionError(
        `Failed to launch Tirion CLI: ${err.message || "Unknown error"}`
      );
    }

    if (processResult.killed || processResult.exitCode === 143) {
      throw new WorkerExecutionError(
        `Tirion timed out after ${timeoutSeconds}s`,
        504,
        "WORKER_TIMEOUT"
      );
    }

    if (processResult.exitCode !== 0) {
      const stderrExcerpt = truncateUtf8Tail(
        processResult.stderr || processResult.stdout || "No error output",
        2048
      ).content;
      throw new WorkerExecutionError(
        `Tirion exited with code ${processResult.exitCode}: ${stderrExcerpt}`,
        502,
        "WORKER_EXECUTION_ERROR",
        { exitCode: processResult.exitCode }
      );
    }

    const parsed = extractSummaryFromStdout(
      processResult.stdout,
      input.maxOutputBytes
    );

    return {
      exitCode: 0,
      summary: parsed.summary || "Tirion completed execution.",
      stdout: truncateUtf8Tail(processResult.stdout, input.maxOutputBytes).content,
      stderr: truncateUtf8Tail(processResult.stderr, 8192).content,
      durationMs: parsed.durationMs,
      sessionId: parsed.sessionId,
    };
  }
}
