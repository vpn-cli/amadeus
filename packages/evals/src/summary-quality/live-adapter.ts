import { createSummaryLlmAdapter } from "@amadeus/server/src/adapters/factory.js";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { NodeTimerScheduler } from "@amadeus/server/src/runtime/timers.js";
import type { SummaryAdapterOptions } from "../cli-shared.js";

/**
 * The live adapter of the summary quality eval: the summary adapter of the server
 * (`createSummaryLlmAdapter`), with the summary model, the maximum tokens and the temperature of the
 * call summary. The provider URL and the vendor code stay in the adapters of the server. To make
 * the adapter sends no request.
 *
 * Only a live run of the summary command (`pnpm eval summary --live`) loads this module, and only a
 * person starts that run. This module is not in index.ts.
 */

/**
 * The environment of the summary adapter. It never reads the environment of the process, so the
 * fake or demo selection of the process (LLM_PROVIDER, VOICE_ADAPTERS) cannot select the fake
 * adapter, and the key of the app (key alias 1) is never used. LLM_PROVIDER "groq" selects a real
 * LLM for both providers. The provider option of the factory then selects groq or local.
 */
export function summaryAdapterEnv(options: SummaryAdapterOptions): Record<string, string | undefined> {
  if (options.provider === "local") {
    return { LLM_PROVIDER: "groq", LOCAL_LLM_BASE_URL: options.baseUrl ?? "" };
  }
  return { LLM_PROVIDER: "groq", GROQ_API_KEY: options.apiKey };
}

/**
 * Makes the adapter of the summary model. For groq it needs the key in `apiKey`. For local it
 * needs the URL in `baseUrl`, and it throws an Error that names LOCAL_LLM_BASE_URL if the URL is
 * absent or not valid.
 */
export function createLiveSummaryAdapter(options: SummaryAdapterOptions): LlmAdapter {
  return createSummaryLlmAdapter({
    model: options.model,
    provider: options.provider,
    scheduler: new NodeTimerScheduler(),
    env: summaryAdapterEnv(options),
  });
}
