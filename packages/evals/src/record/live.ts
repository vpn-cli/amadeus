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

/**
 * The default time limit of the limit read of a record run, in ms. If the provider gives no response
 * in this time, the limit read stops, so the command does not wait a long time.
 */
export const RECORD_LIMIT_READ_TIMEOUT_MS = 30_000;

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
  /** The time limit of the limit read, in ms. Default: RECORD_LIMIT_READ_TIMEOUT_MS. */
  readonly limitReadTimeoutMs?: number;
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
      const timeoutMs = options.limitReadTimeoutMs ?? RECORD_LIMIT_READ_TIMEOUT_MS;
      // A new signal for each limit read: the signal of an earlier read can be aborted already.
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const limits = await readGroqRequestLimits({
          apiKey,
          model,
          dispatcher,
          signal,
          ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        });
        return limits.remainingRequests;
      } catch (error) {
        if (signal.aborted) {
          throw new Error(`The limit read got no response in ${timeoutMs} ms.`, { cause: error });
        }
        throw error;
      }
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
