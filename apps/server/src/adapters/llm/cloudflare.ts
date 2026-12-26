import type { Dispatcher } from "undici";
import { GroqLlmAdapter, type GroqLlmAdapterOptions, type GroqStreamLogger } from "./groq.js";
import type { LlmRateLimitRegistry } from "./rate-limits.js";

/** The Cloudflare API. Workers AI has an OpenAI-compatible endpoint below each account. */
export const CLOUDFLARE_API_BASE_URL = "https://api.cloudflare.com/client/v4";

/** The OpenAI-compatible Workers AI endpoint of one account. */
export function cloudflareBaseUrl(accountId: string): string {
  return `${CLOUDFLARE_API_BASE_URL}/accounts/${encodeURIComponent(accountId.trim())}/ai/v1`;
}

export interface CloudflareLlmAdapterOptions {
  readonly accountId: string;
  readonly apiToken: string;
  /** A Workers AI model id, for example "@cf/google/gemma-4-26b-a4b-it". */
  readonly model: string;
  readonly baseUrl?: string;
  readonly dispatcher?: Dispatcher;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly promptVersion?: string;
  readonly logger?: GroqStreamLogger;
  readonly rateLimits?: LlmRateLimitRegistry;
}

/**
 * A Cloudflare Workers AI chain entry. It sends no reasoning_effort and no
 * reasoning_format, because it is not known if this endpoint accepts them.
 */
export function createCloudflareLlmAdapter(options: CloudflareLlmAdapterOptions): GroqLlmAdapter {
  const adapterOptions: GroqLlmAdapterOptions = {
    name: "cloudflare",
    apiKey: options.apiToken,
    model: options.model,
    baseUrl: options.baseUrl ?? cloudflareBaseUrl(options.accountId),
    ...(options.dispatcher !== undefined ? { dispatcher: options.dispatcher } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.promptVersion !== undefined ? { promptVersion: options.promptVersion } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.rateLimits !== undefined ? { rateLimits: options.rateLimits } : {}),
  };
  return new GroqLlmAdapter(adapterOptions);
}
