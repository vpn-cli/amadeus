import { GroqLlmAdapter } from "@amadeus/server/src/adapters/llm/groq.js";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { JudgeConfig } from "./config.js";

/**
 * Makes the live adapter of the judge model: the Groq LLM adapter of the server, with the model,
 * the temperature, the maximum tokens and the reasoning options of the judge config. The provider
 * URL and the vendor code stay in the adapter of the server. To make the adapter sends no request.
 *
 * Only a live judge run (`pnpm eval judge --live`) loads this module, and only a person starts that
 * run. This module is not in index.ts.
 */
export function createLiveJudgeAdapter(options: { readonly apiKey: string; readonly config: JudgeConfig }): LlmAdapter {
  const { apiKey, config } = options;
  return new GroqLlmAdapter({
    apiKey,
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
    ...(config.reasoningFormat === undefined ? {} : { reasoningFormat: config.reasoningFormat }),
  });
}
