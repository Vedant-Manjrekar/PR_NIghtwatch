import { NextResponse } from "next/server";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(
    message: string,
    statusCode = 500,
    code = "INTERNAL_ERROR",
    details?: unknown
  ) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 400, "VALIDATION_ERROR", details);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 404, "NOT_FOUND", details);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 409, "CONFLICT", details);
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string, code = "FORBIDDEN", details?: unknown) {
    super(message, 403, code, details);
  }
}

export class ProviderNotConfiguredError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 503, "AI_PROVIDER_NOT_CONFIGURED", details);
  }
}

export class ProviderExecutionError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 502, "AI_PROVIDER_ERROR", details);
  }
}

export class StaleFindingError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 409, "STALE_FINDING", details);
  }
}

export class WorkerUnavailableError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 503, "WORKER_UNAVAILABLE", details);
  }
}

export class WorkerExecutionError extends AppError {
  constructor(
    message: string,
    statusCode = 502,
    code = "WORKER_EXECUTION_ERROR",
    details?: unknown
  ) {
    super(message, statusCode, code, details);
  }
}

export class GitHubApiError extends AppError {
  public readonly githubStatus: number;

  constructor(
    message: string,
    githubStatus: number,
    code = "GITHUB_API_ERROR",
    details?: unknown
  ) {
    const httpStatus =
      githubStatus === 401 || githubStatus === 403 || githubStatus === 429
        ? 502
        : githubStatus >= 500
          ? 502
          : githubStatus;
    super(message, httpStatus, code, details);
    this.githubStatus = githubStatus;
  }
}

export function errorToResponse(error: unknown): NextResponse {
  if (error instanceof AppError) {
    return NextResponse.json(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
      { status: error.statusCode }
    );
  }

  const message =
    error instanceof Error ? error.message : "An unexpected error occurred";
  return NextResponse.json(
    {
      error: {
        code: "INTERNAL_ERROR",
        message,
      },
    },
    { status: 500 }
  );
}
