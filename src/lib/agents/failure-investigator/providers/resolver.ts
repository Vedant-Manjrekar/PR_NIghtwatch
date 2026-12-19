import type { AiProviderName, AppConfig } from "@/config/env";
import { ProviderNotConfiguredError } from "@/lib/errors";
import type { FetchFn } from "@/services/github-client";
import type { FailureAnalysisProvider } from "../types";
import { AnthropicFailureAnalysisProvider } from "./anthropic";
import { GeminiFailureAnalysisProvider } from "./gemini";
import { OpenAIFailureAnalysisProvider } from "./openai";

function buildProvider(
  provider: AiProviderName,
  config: AppConfig,
  fetchImpl?: FetchFn
): FailureAnalysisProvider | null {
  switch (provider) {
    case "openai":
      if (!config.openaiApiKey) return null;
      return new OpenAIFailureAnalysisProvider({
        apiKey: config.openaiApiKey,
        model: config.openaiModel,
        baseUrl: config.openaiBaseUrl,
        timeoutMs: config.aiRequestTimeoutMs,
        fetchImpl,
      });
    case "anthropic":
      if (!config.anthropicApiKey) return null;
      return new AnthropicFailureAnalysisProvider({
        apiKey: config.anthropicApiKey,
        model: config.anthropicModel,
        timeoutMs: config.aiRequestTimeoutMs,
        fetchImpl,
      });
    case "gemini":
      if (!config.geminiApiKey) return null;
      return new GeminiFailureAnalysisProvider({
        apiKey: config.geminiApiKey,
        model: config.geminiModel,
        timeoutMs: config.aiRequestTimeoutMs,
        fetchImpl,
      });
  }
}

export function resolveFailureAnalysisProvider(
  config: AppConfig,
  fetchImpl?: FetchFn
): FailureAnalysisProvider {
  if (config.aiProvider) {
    const explicit = buildProvider(config.aiProvider, config, fetchImpl);
    if (!explicit) {
      throw new ProviderNotConfiguredError(
        `AI_PROVIDER is set to '${config.aiProvider}', but its corresponding API key is not configured.`,
        {
          aiProvider: config.aiProvider,
          requiredEnvVars:
            config.aiProvider === "openai"
              ? ["OPENAI_API_KEY"]
              : config.aiProvider === "anthropic"
                ? ["ANTHROPIC_API_KEY"]
                : ["GEMINI_API_KEY"],
        }
      );
    }
    return explicit;
  }

  const candidateOrder: AiProviderName[] = ["openai", "anthropic", "gemini"];
  for (const candidate of candidateOrder) {
    const resolved = buildProvider(candidate, config, fetchImpl);
    if (resolved) {
      return resolved;
    }
  }

  throw new ProviderNotConfiguredError(
    "No AI analysis provider is configured. Set AI_PROVIDER and a matching API key (OPENAI_API_KEY, ANTHROPIC_API_KEY, or GEMINI_API_KEY) in environment variables.",
    {
      supportedProviders: ["openai", "anthropic", "gemini"],
      requiredEnvVars: [
        "AI_PROVIDER",
        "OPENAI_API_KEY | ANTHROPIC_API_KEY | GEMINI_API_KEY",
      ],
    }
  );
}
