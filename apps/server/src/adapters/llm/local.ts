import type { Dispatcher } from "undici";
import { GroqLlmAdapter, type GroqLlmAdapterOptions, type GroqStreamLogger } from "./groq.js";
import type { LlmRateLimitRegistry } from "./rate-limits.js";

/**
 * Parses LOCAL_LLM_BASE_URL: the OpenAI-compatible endpoint of a local server
 * (for example llama-server). Accepts only http and https. Removes a trailing "/".
 * It refuses a user name or a password in the URL: fetch rejects such a URL, and the
 * text of that error holds the full URL. No error of this function holds the value.
 */
export function parseLocalLlmBaseUrl(value: string): string {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid LOCAL_LLM_BASE_URL: the value is not a URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Invalid LOCAL_LLM_BASE_URL: the protocol must be http or https, not "${url.protocol}"`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("Invalid LOCAL_LLM_BASE_URL: the URL must have no user name and no password");
  }
  return trimmed.replace(/\/$/, "");
}

export interface LocalLlmAdapterOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly dispatcher?: Dispatcher;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly promptVersion?: string;
  readonly logger?: GroqStreamLogger;
  readonly rateLimits?: LlmRateLimitRegistry;
}

/**
 * A local OpenAI-compatible chain entry. It sends no authorization header, and no
 * reasoning_effort or reasoning_format, because it is not known if the server accepts them.
 */
export function createLocalLlmAdapter(options: LocalLlmAdapterOptions): GroqLlmAdapter {
  const adapterOptions: GroqLlmAdapterOptions = {
    name: "local",
    apiKey: "",
    model: options.model,
    baseUrl: parseLocalLlmBaseUrl(options.baseUrl),
    ...(options.dispatcher !== undefined ? { dispatcher: options.dispatcher } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.promptVersion !== undefined ? { promptVersion: options.promptVersion } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.rateLimits !== undefined ? { rateLimits: options.rateLimits } : {}),
  };
  return new GroqLlmAdapter(adapterOptions);
}
