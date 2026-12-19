import { ProviderExecutionError } from "@/lib/errors";
import type { FetchFn } from "@/services/github-client";
import {
  buildInvestigationUserPrompt,
  FAILURE_INVESTIGATOR_SYSTEM_PROMPT,
} from "../prompt";
import type {
  FailureAnalysisProvider,
  InvestigationAnalysis,
  InvestigationEvidence,
} from "../types";
import { parseProviderAnalysisJson, postProviderJson } from "./http-utils";

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
      }>;
    };
  }>;
}

export interface GeminiProviderOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
  fetchImpl?: FetchFn;
}

export class GeminiFailureAnalysisProvider implements FailureAnalysisProvider {
  public readonly name: string;

  constructor(private readonly options: GeminiProviderOptions) {
    this.name = `gemini:${options.model}`;
  }

  async analyze(evidence: InvestigationEvidence): Promise<InvestigationAnalysis> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.options.model
    )}:generateContent`;

    const data = await postProviderJson<GeminiGenerateContentResponse>({
      providerName: this.name,
      url,
      headers: {
        "x-goog-api-key": this.options.apiKey,
      },
      body: {
        systemInstruction: {
          parts: [{ text: FAILURE_INVESTIGATOR_SYSTEM_PROMPT }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: buildInvestigationUserPrompt(evidence) }],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      },
      timeoutMs: this.options.timeoutMs,
      fetchImpl: this.options.fetchImpl,
    });

    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      throw new ProviderExecutionError(`${this.name} returned an empty response`);
    }

    return parseProviderAnalysisJson(text, this.name);
  }
}
