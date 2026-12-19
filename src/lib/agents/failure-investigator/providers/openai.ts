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

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

export interface OpenAIProviderOptions {
  apiKey: string;
  model: string;
  baseUrl: string;
  timeoutMs: number;
  fetchImpl?: FetchFn;
}

export class OpenAIFailureAnalysisProvider implements FailureAnalysisProvider {
  public readonly name: string;

  constructor(private readonly options: OpenAIProviderOptions) {
    this.name = `openai:${options.model}`;
  }

  async analyze(evidence: InvestigationEvidence): Promise<InvestigationAnalysis> {
    const data = await postProviderJson<OpenAIChatResponse>({
      providerName: this.name,
      url: `${this.options.baseUrl}/chat/completions`,
      headers: {
        Authorization: `Bearer ${this.options.apiKey}`,
      },
      body: {
        model: this.options.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: FAILURE_INVESTIGATOR_SYSTEM_PROMPT },
          { role: "user", content: buildInvestigationUserPrompt(evidence) },
        ],
      },
      timeoutMs: this.options.timeoutMs,
      fetchImpl: this.options.fetchImpl,
    });

    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new ProviderExecutionError(`${this.name} returned an empty message`);
    }

    return parseProviderAnalysisJson(content, this.name);
  }
}
