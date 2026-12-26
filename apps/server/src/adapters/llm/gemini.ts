import type { Dispatcher } from "undici";
import { GroqLlmAdapter, type GroqLlmAdapterOptions, type GroqStreamLogger } from "./groq.js";
import type { LlmRateLimitRegistry } from "./rate-limits.js";

/** The OpenAI-compatible endpoint of the Gemini API (Google AI Studio). */
export const GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

const MODELS_PREFIX = "models/";

/**
 * The model id that the OpenAI-compatible endpoint accepts. Trims the value and removes
 * one leading "models/" (the form of the native Gemini API), so both forms work.
 */
export function normalizeGeminiModelId(model: string): string {
  const trimmed = model.trim();
  return trimmed.startsWith(MODELS_PREFIX) ? trimmed.slice(MODELS_PREFIX.length) : trimmed;
}

export interface GeminiLlmAdapterOptions {
  readonly apiKey: string;
  readonly model: string;
  /** Sent as reasoning_effort only when it is given. */
  readonly reasoningEffort?: string;
  readonly baseUrl?: string;
  readonly dispatcher?: Dispatcher;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly promptVersion?: string;
  readonly logger?: GroqStreamLogger;
  readonly rateLimits?: LlmRateLimitRegistry;
}

/** A Gemini chain entry. It never sends reasoning_format, which Gemini does not accept. */
export function createGeminiLlmAdapter(options: GeminiLlmAdapterOptions): GroqLlmAdapter {
  const adapterOptions: GroqLlmAdapterOptions = {
    name: "gemini",
    apiKey: options.apiKey,
    model: normalizeGeminiModelId(options.model),
    baseUrl: options.baseUrl ?? GEMINI_OPENAI_BASE_URL,
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.dispatcher !== undefined ? { dispatcher: options.dispatcher } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.promptVersion !== undefined ? { promptVersion: options.promptVersion } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.rateLimits !== undefined ? { rateLimits: options.rateLimits } : {}),
  };
  return new GroqLlmAdapter(adapterOptions);
}
