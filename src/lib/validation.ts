import { z } from "zod";
import { ValidationError } from "@/lib/errors";

export const syncBodySchema = z
  .object({
    prNumber: z.number().int().positive().optional(),
    includeLogs: z.boolean().optional().default(false),
  })
  .strict();

export const prMonitorRunBodySchema = z
  .object({
    prNumber: z.number().int().positive().optional(),
  })
  .strict();

export const failureInvestigatorRunBodySchema = z
  .object({
    prNumber: z.number().int().positive(),
  })
  .strict();

export const codingWorkerRunBodySchema = z
  .object({
    prNumber: z.number().int().positive(),
    findingIndex: z.number().int().min(0).default(0),
  })
  .strict();

export const verificationRunBodySchema = z
  .object({
    prNumber: z.number().int().positive(),
    workspaceId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(
        /^[a-zA-Z0-9._-]+$/,
        "workspaceId may only contain letters, numbers, '.', '_' and '-'"
      ),
  })
  .strict();

export const qualityGateRunBodySchema = z
  .object({
    prNumber: z.number().int().positive(),
    expectedHeadSha: z.string().trim().min(1).max(64).optional(),
    refresh: z.boolean().optional().default(false),
  })
  .strict();

export const githubPushRunBodySchema = z
  .object({
    prNumber: z.number().int().positive(),
    workspaceId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(
        /^[a-zA-Z0-9._-]+$/,
        "workspaceId may only contain letters, numbers, '.', '_' and '-'"
      ),
    omegaRunId: z.string().trim().min(1).max(128).optional(),
    approvalId: z.string().trim().min(1).max(128).optional(),
    commitMessage: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const approvalDecisionBodySchema = z
  .object({
    runId: z.string().trim().min(1).max(128),
    decision: z.enum(["approved", "rejected"]),
    reason: z.string().trim().max(2000).optional(),
  })
  .strict();

export const listPrsQuerySchema = z.object({
  state: z.enum(["open", "closed", "all"]).default("open"),
  ciStatus: z.enum(["passing", "failing", "pending", "neutral", "none"]).optional(),
  taskStatus: z
    .enum(["pending", "in_progress", "completed", "failed", "skipped"])
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const taskStatusUpdateSchema = z
  .object({
    taskType: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9_-]+$/, "taskType may only contain letters, numbers, _ and -")
      .default("pr_analysis"),
    status: z.enum(["pending", "in_progress", "completed", "failed", "skipped"]),
    summary: z.string().max(10000).nullable().optional(),
    errorMessage: z.string().max(4000).nullable().optional(),
  })
  .strict();

export function parsePositiveIntParam(rawValue: string, fieldName: string): number {
  if (!/^\d+$/.test(rawValue)) {
    throw new ValidationError(`Invalid ${fieldName}: expected a positive integer`);
  }
  const parsed = Number(rawValue);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ValidationError(`Invalid ${fieldName}: expected a positive integer`);
  }
  return parsed;
}

export function parseBooleanQueryParam(
  rawValue: string | null,
  fieldName: string,
  defaultValue = false
): boolean {
  if (rawValue === null) {
    return defaultValue;
  }
  if (rawValue === "true" || rawValue === "1") {
    return true;
  }
  if (rawValue === "false" || rawValue === "0") {
    return false;
  }
  throw new ValidationError(`Invalid ${fieldName}: expected 'true' or 'false'`);
}

export function parseSchema<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(
      "Validation failed",
      result.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      }))
    );
  }
  return result.data;
}

export async function parseOptionalJsonBody<T>(
  request: Request,
  schema: z.ZodType<T>
): Promise<T> {
  const rawText = await request.text();
  if (!rawText.trim()) {
    return parseSchema(schema, {});
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new ValidationError("Request body must be valid JSON");
  }

  return parseSchema(schema, parsedJson);
}

export async function parseRequiredJsonBody<T>(
  request: Request,
  schema: z.ZodType<T>
): Promise<T> {
  const rawText = await request.text();
  if (!rawText.trim()) {
    throw new ValidationError("Request body is required");
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new ValidationError("Request body must be valid JSON");
  }

  return parseSchema(schema, parsedJson);
}
