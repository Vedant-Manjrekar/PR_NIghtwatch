import type Database from "better-sqlite3";
import type { AppConfig } from "@/config/env";
import type { WorkspaceManager } from "@/lib/agents/coding-worker/types";

export type VerificationOverallStatus = "passed" | "failed" | "inconclusive";

export type StepExecutionStatus =
  | "passed"
  | "failed"
  | "not_configured"
  | "skipped"
  | "error";

export type PackageManager = "npm" | "pnpm" | "yarn" | "unknown";

export type FixValidationStatus =
  | "validated"
  | "partial"
  | "not_validated"
  | "no_investigation";

export interface CommandRunOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  errorMessage: string | null;
}

export interface DependencyInstallResult {
  status: StepExecutionStatus;
  packageManager: PackageManager;
  command: string | null;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  errorMessage: string | null;
}

export interface TestExecutionResult {
  status: StepExecutionStatus;
  command: string | null;
  exitCode: number | null;
  durationMs: number;
  passedCount: number | null;
  failedCount: number | null;
  totalCount: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  errorMessage: string | null;
}

export interface LintExecutionResult {
  status: StepExecutionStatus;
  command: string | null;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  errorMessage: string | null;
}

export interface FixValidationResult {
  status: FixValidationStatus;
  findingIndex: number | null;
  findingTitle: string | null;
  targetFile: string | null;
  targetFileModified: boolean;
  modifiedFiles: string[];
  unrelatedFiles: string[];
  evidenceAddressed: boolean | null;
  notes: string[];
}

export interface VerificationReport {
  agent: "verification";
  overallStatus: VerificationOverallStatus;
  prNumber: number;
  workspaceId: string;
  originalHeadSha: string;
  modifiedFiles: string[];
  diffSummary: string;
  dependencyInstall: DependencyInstallResult;
  testResult: TestExecutionResult;
  lintResult: LintExecutionResult;
  fixValidation: FixValidationResult;
  executionErrors: string[];
  securityLimitations: string[];
  timestamp: string;
}

export interface VerificationRunOptions {
  prNumber: number;
  workspaceId: string;
}

export interface VerificationCommandRunner {
  run(options: {
    bin: string;
    args: string[];
    cwd: string;
    timeoutMs: number;
    maxOutputBytes: number;
    restrictNetwork: boolean;
  }): Promise<CommandRunOutput>;
}

export interface VerificationDependencies {
  db?: Database.Database;
  config?: AppConfig;
  workspaceManager?: WorkspaceManager;
  commandRunner?: VerificationCommandRunner;
}
