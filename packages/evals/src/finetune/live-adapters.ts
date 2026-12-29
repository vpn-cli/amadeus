import { createCloudflareLlmAdapter } from "@amadeus/server/src/adapters/llm/cloudflare.js";
import { GroqLlmAdapter } from "@amadeus/server/src/adapters/llm/groq.js";
import { createLocalLlmAdapter } from "@amadeus/server/src/adapters/llm/local.js";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { CALLER_MAX_TOKENS } from "../caller/config.js";
import type { TeacherProvider } from "./teacher.js";

/**
 * The real adapters of a data run and of a local eval run. Only a command that a person starts loads
 * this module. To make an adapter sends no request. The vendor code stays in the server adapters.
 */

export interface LiveAdapterOptions {
  readonly provider: TeacherProvider;
  readonly model: string;
  readonly temperature: number;
  /** Default: `CALLER_MAX_TOKENS`, which has room for reasoning tokens. */
  readonly maxTokens?: number;
  /** The key of groq or the token of cloudflare. "" for local. */
  readonly apiKey: string;
  /** The Cloudflare account. "" for the other providers. */
  readonly accountId: string;
  /** The URL of the local server. "" for the other providers. */
  readonly baseUrl: string;
}

export function createDataRunAdapter(options: LiveAdapterOptions): LlmAdapter {
  const { model, temperature, maxTokens = CALLER_MAX_TOKENS } = options;
  switch (options.provider) {
    case "groq":
      return new GroqLlmAdapter({
        apiKey: options.apiKey,
        model,
        temperature,
        maxTokens,
        reasoningEffort: "low",
        reasoningFormat: "parsed",
      });
    case "cloudflare":
      return createCloudflareLlmAdapter({
        accountId: options.accountId,
        apiToken: options.apiKey,
        model,
        temperature,
        maxTokens,
      });
    case "local":
      return createLocalLlmAdapter({ baseUrl: options.baseUrl, model, temperature, maxTokens });
  }
}
