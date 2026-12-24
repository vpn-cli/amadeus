import {
  AdapterError,
  type LlmAdapter,
  type LlmMessage,
  type LlmStreamEvent,
  type ToolDefinition,
} from "@amadeus/server/src/adapters/types.js";
import type { LlmStreamMeta, LlmStreamWithMeta } from "../replay/replay-llm.js";

/**
 * The request pacing of a record run: the wait before each request, and the retry of a request
 * after a rate-limit error (HTTP 429). The waits use the clock and the sleep function that the
 * caller gives, so a test has no real wait.
 */

/**
 * The minimum time from the start of one request of a record run to the start of the next
 * request, in milliseconds.
 *
 * Source: the HTTP 429 message of day 1 of the E7 live record run, 2026-12-24: "Rate limit reached
 * for model `qwen/qwen3.8-27b` ... on requests per minute (RPM): Limit 10, Used 10, Requested 1."
 * 60000 ms / 10 requests = 6000 ms. The other 500 ms are a margin.
 */
export const RECORD_MIN_REQUEST_INTERVAL_MS = 6500;

/** The maximum number of retries of one request after a rate-limit error (HTTP 429). */
export const RECORD_RATE_LIMIT_MAX_RETRIES = 2;

/** The time that the run adds to the wait that the provider gives after a rate-limit error, in milliseconds. */
export const RECORD_RATE_LIMIT_EXTRA_WAIT_MS = 1000;

/**
 * The maximum wait after a rate-limit error, in milliseconds. If the provider gives no time, the
 * run waits this time. It is more than the window of 60000 ms of a limit per minute.
 */
export const RECORD_RATE_LIMIT_MAX_WAIT_MS = 65_000;

/** A wait of a record run. If the signal aborts, the wait can stop early. */
export type RecordSleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** The real wait of a record run: a timer that stops when the signal aborts. */
export const realRecordSleep: RecordSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const RETRY_TEXT = /try again in\s+((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)/i;
const RETRY_PART = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi;
const UNIT_MS: Readonly<Record<string, number>> = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };

/**
 * Gives the time of the text "try again in <time>" of a provider message, in milliseconds, for
 * example 6000 for "Please try again in 6s." and 62500 for "try again in 1m2.5s". Gives `null` if
 * the message has no such time.
 */
export function providerRetryMs(message: string): number | null {
  const time = RETRY_TEXT.exec(message)?.[1];
  if (time === undefined) {
    return null;
  }
  let total = 0;
  for (const [, value, unit] of time.matchAll(RETRY_PART)) {
    total += Number(value) * (UNIT_MS[(unit ?? "").toLowerCase()] ?? 0);
  }
  return total;
}

/**
 * Gives the wait before the retry of a request, in milliseconds, or `null` if `error` is not a
 * rate-limit error. A rate-limit error is an `AdapterError` with the HTTP status 429. The Groq
 * adapter gives such an error for a 429 response, with the text of the provider as the message.
 * The error does not have the `retry-after` header, so the time comes from the text
 * ("Please try again in 6s."). The wait is that time + RECORD_RATE_LIMIT_EXTRA_WAIT_MS, with a
 * maximum of RECORD_RATE_LIMIT_MAX_WAIT_MS. If the text gives no time, the wait is the maximum.
 */
export function rateLimitWaitMs(error: unknown): number | null {
  if (!(error instanceof AdapterError) || error.statusCode !== 429) {
    return null;
  }
  const providerMs = providerRetryMs(error.message);
  if (providerMs === null) {
    return RECORD_RATE_LIMIT_MAX_WAIT_MS;
  }
  return Math.min(Math.ceil(providerMs) + RECORD_RATE_LIMIT_EXTRA_WAIT_MS, RECORD_RATE_LIMIT_MAX_WAIT_MS);
}

export interface RequestPacerOptions {
  /** The clock of the waits, in milliseconds. It must not go back. */
  readonly now: () => number;
  readonly sleep: RecordSleep;
  /** The minimum time from the start of one request to the start of the next request, in milliseconds. If `0`, no wait. */
  readonly minRequestIntervalMs: number;
}

/**
 * The waits of one record run. One pacer serves all requests of the run, because the limit of the
 * provider is for the model, not for one scenario.
 */
export class RequestPacer {
  readonly #now: () => number;
  readonly #sleep: RecordSleep;
  readonly #minRequestIntervalMs: number;
  #lastRequestAt: number | null = null;
  #activeWaits = 0;
  #waitStartedAt = 0;
  #waitedMs = 0;
  #lastSessionNow = Number.NEGATIVE_INFINITY;

  constructor(options: RequestPacerOptions) {
    this.#now = options.now;
    this.#sleep = options.sleep;
    this.#minRequestIntervalMs = options.minRequestIntervalMs;
  }

  /**
   * The time of the clock without the waits of this pacer, in milliseconds. The session of a
   * record run uses it as the clock of the `real` pacing. Thus its virtual time does not move while
   * the run waits, and the timeouts of the session do not include a wait.
   *
   * This clock never goes back. The rounding of floating-point numbers can make the value after a
   * wait a very small amount less than the value in the wait, so the clock keeps the larger value.
   */
  readonly sessionNow = (): number => {
    const value = this.#activeWaits > 0 ? this.#waitStartedAt - this.#waitedMs : this.#now() - this.#waitedMs;
    if (value > this.#lastSessionNow) {
      this.#lastSessionNow = value;
    }
    return this.#lastSessionNow;
  };

  /** Waits `ms` milliseconds. If the signal aborts, the wait stops early. */
  async wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.#activeWaits === 0) {
      this.#waitStartedAt = this.#now();
    }
    this.#activeWaits += 1;
    try {
      await (signal === undefined ? this.#sleep(ms) : sleepUntilAbort(this.#sleep, ms, signal));
    } finally {
      this.#activeWaits -= 1;
      if (this.#activeWaits === 0) {
        this.#waitedMs += this.#now() - this.#waitStartedAt;
      }
    }
  }

  /**
   * Waits until `minRequestIntervalMs` passed since the start of the previous request, then keeps
   * the time as the start of a new request. Gives `false`, and starts no request, if the signal aborts.
   */
  async startRequest(signal: AbortSignal): Promise<boolean> {
    if (this.#lastRequestAt !== null) {
      const waitMs = this.#lastRequestAt + this.#minRequestIntervalMs - this.#now();
      if (waitMs > 0) {
        await this.wait(waitMs, signal);
      }
    }
    if (signal.aborted) {
      return false;
    }
    this.#lastRequestAt = this.#now();
    return true;
  }
}

/** Waits for `sleep`, or until the signal aborts. */
function sleepUntilAbort(sleep: RecordSleep, ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    sleep(ms, signal).then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface PacedAdapterOptions {
  readonly pacer: RequestPacer;
  /** The maximum number of retries of one request after a rate-limit error. If `0`, no retry. */
  readonly maxRateLimitRetries: number;
  /** Called one time for each request that goes to the inner adapter. A retry is also a request. */
  readonly onRequest: () => void;
  /** Called before the wait of each retry. `retry` is 1 for the first retry. */
  readonly onRateLimitRetry?: (retry: { readonly waitMs: number; readonly retry: number }) => void;
}

/**
 * Gives an adapter with the name and the model of `inner`. Before each request, it waits for the
 * pacer. After a rate-limit error that comes before the first event of the stream, it waits for
 * `rateLimitWaitMs` and sends the same request again, a maximum of `maxRateLimitRetries` times.
 * Other errors, and the last rate-limit error, go to the caller unchanged. The caller sees one
 * stream for each request, also when there are retries.
 */
export function pacedAdapter(inner: LlmAdapter, options: PacedAdapterOptions): LlmAdapter {
  const stream: LlmStreamWithMeta = (messages, tools, signal, meta) =>
    pacedStream(inner, options, { messages, tools, signal, meta });
  return { name: inner.name, model: inner.model, stream };
}

interface StreamCall {
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly signal: AbortSignal;
  readonly meta: LlmStreamMeta | undefined;
}

async function* pacedStream(
  inner: LlmAdapter,
  options: PacedAdapterOptions,
  call: StreamCall,
): AsyncGenerator<LlmStreamEvent> {
  const { messages, tools, signal, meta } = call;
  for (let retries = 0; ; retries += 1) {
    if (!(await options.pacer.startRequest(signal))) {
      yield { type: "done", finishReason: "abort" };
      return;
    }
    options.onRequest();
    let started = false;
    try {
      for await (const event of (inner.stream as LlmStreamWithMeta).call(inner, messages, tools, signal, meta)) {
        started = true;
        yield event;
      }
      return;
    } catch (error) {
      const waitMs = started || retries >= options.maxRateLimitRetries ? null : rateLimitWaitMs(error);
      if (waitMs === null) {
        throw error;
      }
      options.onRateLimitRetry?.({ waitMs, retry: retries + 1 });
      await options.pacer.wait(waitMs, signal);
    }
  }
}
