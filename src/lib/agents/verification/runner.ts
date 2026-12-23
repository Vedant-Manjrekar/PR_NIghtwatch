import { execFile } from "node:child_process";
import path from "node:path";
import { truncateUtf8Tail } from "@/lib/text";
import type { CommandRunOutput, VerificationCommandRunner } from "./types";

const SENSITIVE_ENV_KEYS = [
  "GITHUB_TOKEN",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AI_PROVIDER",
];

const PROD_SUPPRESSION_ENV_KEYS = [
  "npm_config_production",
  "NPM_CONFIG_PRODUCTION",
  "npm_config_omit",
  "NPM_CONFIG_OMIT",
  "npm_config_only",
  "NPM_CONFIG_ONLY",
  "YARN_PRODUCTION",
  "NODE_PATH",
];

function isExternalNodeModulesBin(entry: string, workspaceBin: string): boolean {
  const normalized = path.resolve(entry);
  if (normalized === workspaceBin) {
    return false;
  }
  const suffix = `${path.sep}node_modules${path.sep}.bin`;
  return normalized.endsWith(suffix);
}

export function buildSanitizedVerificationEnv(
  options: {
    baseEnv?: Record<string, string | undefined>;
    restrictNetwork: boolean;
    workspacePath?: string;
  }
): Record<string, string | undefined> {
  const sanitized: Record<string, string | undefined> = {
    ...(options.baseEnv ?? process.env),
  };

  for (const key of SENSITIVE_ENV_KEYS) {
    delete sanitized[key];
  }

  for (const key of PROD_SUPPRESSION_ENV_KEYS) {
    delete sanitized[key];
  }

  // Ensure devDependencies (e.g. Jest, ESLint) are installed and executed even when
  // the parent Next.js server runs with NODE_ENV=production.
  sanitized.NODE_ENV = "test";
  sanitized.CI = "true";
  sanitized.NO_UPDATE_NOTIFIER = "1";
  sanitized.GIT_TERMINAL_PROMPT = "0";

  if (options.workspacePath) {
    const workspaceBin = path.join(path.resolve(options.workspacePath), "node_modules", ".bin");
    const rawPath = sanitized.PATH ?? sanitized.Path ?? "";
    const filteredEntries = rawPath
      .split(path.delimiter)
      .filter((entry) => entry.length > 0 && !isExternalNodeModulesBin(entry, workspaceBin));

    sanitized.PATH = [workspaceBin, ...filteredEntries].join(path.delimiter);
    if ("Path" in sanitized && sanitized.Path !== sanitized.PATH) {
      delete sanitized.Path;
    }
  }

  if (options.restrictNetwork) {
    // Best-effort network restriction for Node/npm test runners when OS sandbox is unavailable.
    sanitized.npm_config_offline = "true";
    sanitized.HTTP_PROXY = "http://127.0.0.1:0";
    sanitized.HTTPS_PROXY = "http://127.0.0.1:0";
    sanitized.ALL_PROXY = "http://127.0.0.1:0";
    sanitized.NO_PROXY = "";
  }

  return sanitized;
}

export function parseTestCounts(output: string): {
  passedCount: number | null;
  failedCount: number | null;
  totalCount: number | null;
} {
  // Jest / Vitest format: "Tests: 2 failed, 5 passed, 7 total" or "Tests  5 passed (5)"
  const jestLine = output.match(/Tests:\s+([^\n]+)/i);
  if (jestLine) {
    const line = jestLine[1];
    const failedMatch = line.match(/(\d+)\s+failed/i);
    const passedMatch = line.match(/(\d+)\s+passed/i);
    const totalMatch = line.match(/(\d+)\s+total/i);

    const failed = failedMatch ? Number(failedMatch[1]) : 0;
    const passed = passedMatch ? Number(passedMatch[1]) : 0;
    const total = totalMatch ? Number(totalMatch[1]) : passed + failed;

    if (failedMatch || passedMatch) {
      return {
        passedCount: passed,
        failedCount: failed,
        totalCount: total,
      };
    }
  }

  // Vitest summary: "Tests  5 passed (5)" or "Tests  1 failed | 4 passed (5)"
  const vitestMatch = output.match(
    /Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/i
  );
  if (vitestMatch) {
    const failed = vitestMatch[1] ? Number(vitestMatch[1]) : 0;
    const passed = Number(vitestMatch[2]);
    const total = Number(vitestMatch[3]);
    return {
      passedCount: passed,
      failedCount: failed,
      totalCount: total,
    };
  }

  // Mocha / Node test runner: "12 passing", "2 failing"
  const mochaPass = output.match(/(\d+)\s+passing\b/i);
  const mochaFail = output.match(/(\d+)\s+failing\b/i);
  if (mochaPass || mochaFail) {
    const passed = mochaPass ? Number(mochaPass[1]) : 0;
    const failed = mochaFail ? Number(mochaFail[1]) : 0;
    return {
      passedCount: passed,
      failedCount: failed,
      totalCount: passed + failed,
    };
  }

  return {
    passedCount: null,
    failedCount: null,
    totalCount: null,
  };
}

export type ExecProcessFn = (
  bin: string,
  args: string[],
  options: {
    cwd: string;
    timeout: number;
    maxBuffer: number;
    env: Record<string, string | undefined>;
  }
) => Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  errorMessage: string | null;
}>;

const defaultExecProcess: ExecProcessFn = (bin, args, options) => {
  return new Promise((resolve) => {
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
            timedOut: false,
            errorMessage: null,
          });
          return;
        }

        const err = error as NodeJS.ErrnoException & {
          code?: string | number;
          killed?: boolean;
          signal?: string | null;
        };

        const timedOut = Boolean(err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT");
        const exitCode = typeof err.code === "number" ? err.code : timedOut ? 143 : 1;

        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          timedOut,
          errorMessage: err.message || "Command execution failed",
        });
      }
    );
  });
};

export class SafeCommandRunner implements VerificationCommandRunner {
  constructor(private readonly execImpl: ExecProcessFn = defaultExecProcess) {}

  async run(options: {
    bin: string;
    args: string[];
    cwd: string;
    timeoutMs: number;
    maxOutputBytes: number;
    restrictNetwork: boolean;
  }): Promise<CommandRunOutput> {
    const start = Date.now();
    const env = buildSanitizedVerificationEnv({
      restrictNetwork: options.restrictNetwork,
      workspacePath: options.cwd,
    });

    const result = await this.execImpl(options.bin, options.args, {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: Math.max(options.maxOutputBytes * 4, 1024 * 1024),
      env,
    });

    const durationMs = Date.now() - start;
    const boundedStdout = truncateUtf8Tail(result.stdout, options.maxOutputBytes);
    const boundedStderr = truncateUtf8Tail(result.stderr, options.maxOutputBytes);

    return {
      exitCode: result.exitCode,
      stdout: boundedStdout.content,
      stderr: boundedStderr.content,
      durationMs,
      timedOut: result.timedOut,
      truncated: boundedStdout.truncated || boundedStderr.truncated,
      errorMessage: result.timedOut
        ? `Command timed out after ${Math.ceil(options.timeoutMs / 1000)}s`
        : result.errorMessage,
    };
  }
}
