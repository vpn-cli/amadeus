import {
  createGroqHttpAgent,
  type GroqFetch,
  GroqLlmAdapter,
  readGroqRequestLimits,
} from "@amadeus/server/src/adapters/llm/groq.js";
import { AdapterError, type LlmAdapter, type LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_PROMPT_VERSION } from "@amadeus/server/src/runtime/executors/context.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import type { RecordLive } from "../cli-shared.js";

/**
 * The live parts of a record run (`pnpm eval record --live`): the limit read and the LLM adapters of
 * the Groq adapter module of the server. The provider URL, the rate-limit headers and the HTTP code
 * stay in that module. To make these parts sends no request.
 *
 * Only a live record run without `io.recordLive` loads this module, and only a person starts that
 * run. This module is not in index.ts.
 */

/** The name of an adapter of a failover model in a record run. */
export const RECORD_NO_FAILOVER_NAME = "record-no-failover";

/** The error of the `stream` of a failover adapter in a record run. */
export const RECORD_NO_FAILOVER_MESSAGE = "The record run sends no request to a failover model.";

/**
 * An adapter for a failover model. Its `stream` gives an error and sends no request: a record run
 * records only the responses of the first model (ROADMAP section 5.4).
 */
function noFailoverAdapter(model: string): LlmAdapter {
  return {
    name: RECORD_NO_FAILOVER_NAME,
    model,
    stream: (): AsyncIterable<LlmStreamEvent> => ({
      [Symbol.asyncIterator]: () => ({
        next: () =>
          Promise.reject(
            new AdapterError({ stage: "llm", code: "llm_error", message: RECORD_NO_FAILOVER_MESSAGE, retryable: false }),
          ),
      }),
    }),
  };
}

export interface CreateRecordLiveOptions {
  /** The fetch of the limit read. Default: the fetch of the Groq adapter module. Tests give a mocked fetch. */
  readonly fetchImpl?: GroqFetch;
}

/**
 * Makes the live parts of a record run. One HTTP dispatcher serves the limit read and the adapters,
 * and `close` closes it. This function sends no request.
 */
export function createRecordLive(options: CreateRecordLiveOptions = {}): RecordLive {
  const dispatcher = createGroqHttpAgent();
  return {
    pacing: "real",
    readRemainingRequests: async ({ apiKey, model }) => {
      const limits = await readGroqRequestLimits({
        apiKey,
        model,
        dispatcher,
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      });
      return limits.remainingRequests;
    },
    createAdapters: ({ apiKey }) =>
      DEFAULT_SESSION_CONFIG.llmModels.map((entry, index) =>
        index === 0
          ? new GroqLlmAdapter({
              apiKey,
              model: entry.model,
              reasoningEffort: entry.reasoningEffort,
              promptVersion: DEFAULT_PROMPT_VERSION,
              ...(entry.reasoningFormat === undefined ? {} : { reasoningFormat: entry.reasoningFormat }),
              dispatcher,
            })
          : noFailoverAdapter(entry.model),
      ),
    close: async () => {
      await dispatcher.close();
    },
  };
}
