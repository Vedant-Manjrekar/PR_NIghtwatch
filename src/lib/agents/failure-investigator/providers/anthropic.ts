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

interface AnthropicMessagesResponse {
  content?: Array<{
    type?: string;
    text?: string;
  }>;
}

export interface AnthropicProviderOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
  fetchImpl?: FetchFn;
}

export class AnthropicFailureAnalysisProvider implements FailureAnalysisProvider {
  public readonly name: string;

  constructor(private readonly options: AnthropicProviderOptions) {
    this.name = `anthropic:${options.model}`;
  }

  async analyze(evidence: InvestigationEvidence): Promise<InvestigationAnalysis> {
    const data = await postProviderJson<AnthropicMessagesResponse>({
      providerName: this.name,
      url: "https://api.anthropic.com/v1/messages",
      headers: {
        "x-api-key": this.options.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: {
        model: this.options.model,
        max_tokens: 4096,
        temperature: 0.1,
        system: FAILURE_INVESTIGATOR_SYSTEM_PROMPT,
        messages: [
          { role: "user", content: buildInvestigationUserPrompt(evidence) },
        ],
      },
      timeoutMs: this.options.timeoutMs,
      fetchImpl: this.options.fetchImpl,
    });

    const textBlock = data.content?.find((block) => block.type === "text" && block.text);
    if (!textBlock?.text) {
      throw new ProviderExecutionError(`${this.name} returned an empty response`);
    }

    return parseProviderAnalysisJson(textBlock.text, this.name);
  }
}
