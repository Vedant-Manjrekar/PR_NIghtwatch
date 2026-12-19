import { ProviderExecutionError } from "@/lib/errors";
import type { FetchFn } from "@/services/github-client";
import { investigationAnalysisSchema, type InvestigationAnalysis } from "../types";

export async function postProviderJson<T>(options: {
  providerName: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  fetchImpl?: FetchFn;
}): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(options.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...options.headers,
      },
      body: JSON.stringify(options.body),
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new ProviderExecutionError(
        `${options.providerName} request timed out after ${options.timeoutMs}ms`
      );
    }
    const reason = error instanceof Error ? error.message : "Network error";
    throw new ProviderExecutionError(`${options.providerName} network error: ${reason}`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    let detail = response.statusText || `HTTP ${response.status}`;
    try {
      const text = await response.text();
      if (text) {
        detail = text.slice(0, 500);
      }
    } catch {
      // Ignore error payload read failures
    }
    throw new ProviderExecutionError(
      `${options.providerName} returned HTTP ${response.status}: ${detail}`
    );
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new ProviderExecutionError(`${options.providerName} returned invalid JSON response`);
  }
}

export function parseProviderAnalysisJson(
  rawText: string,
  providerName: string
): InvestigationAnalysis {
  const trimmed = rawText.trim();
  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    throw new ProviderExecutionError(
      `${providerName} returned non-JSON analysis output`
    );
  }

  const validated = investigationAnalysisSchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    throw new ProviderExecutionError(
      `${providerName} output failed schema validation: ${issues}`
    );
  }

  return validated.data;
}
