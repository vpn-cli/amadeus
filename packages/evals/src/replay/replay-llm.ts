import type { LlmAdapter, LlmMessage, LlmStreamEvent, ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { normalizeLlmStreamEvent, RECORDING_VERSION, type Recording, type RecordingEntry } from "./recording-store.js";
import {
  buildLlmRequest,
  describeRequestDifference,
  llmRequestKey,
  type LlmRequest,
  type LlmToolChoice,
} from "./request-key.js";

/**
 * The 4th argument that the session runtime gives to `LlmAdapter.stream`. The `LlmAdapter`
 * interface has 3 parameters, so the adapters of this file accept it as an optional parameter.
 * The object can have more fields (for example `turnId`). The recorder sends it on unchanged.
 */
export interface LlmStreamMeta {
  readonly toolChoice?: LlmToolChoice;
}

/** The signature of `LlmAdapter.stream` with the 4th argument of the session runtime. */
export type LlmStreamWithMeta = (
  messages: readonly LlmMessage[],
  tools: readonly ToolDefinition[],
  signal: AbortSignal,
  meta?: LlmStreamMeta,
) => AsyncIterable<LlmStreamEvent>;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface RecorderSlot {
  readonly request: LlmRequest;
  entry: RecordingEntry | null;
  problem: string | null;
}

/**
 * Records the LLM responses of one scenario. Use `wrap` on each LLM adapter of the session. After
 * the scenario, `toRecording` gives the recording.
 *
 * A stream is kept only if it is complete: it has a `done` event that is not an abort, and the
 * adapter gave no error. Each stream that is not complete is a line in `problems`.
 */
export class LlmRecorder {
  readonly #scenarioId: string;
  readonly #slots: RecorderSlot[] = [];

  constructor(options: { readonly scenarioId: string }) {
    this.#scenarioId = options.scenarioId;
  }

  /** The number of calls of `stream` on the wrapped adapters. */
  get requestCount(): number {
    return this.#slots.length;
  }

  /** One line for each request that has no complete stream. */
  get problems(): readonly string[] {
    const problems: string[] = [];
    this.#slots.forEach((slot, index) => {
      if (slot.entry === null) {
        problems.push(`Request ${index + 1} (${slot.request.model}): ${slot.problem ?? "the stream was not read"}.`);
      }
    });
    return problems;
  }

  /** Gives an adapter with the name and the model of `inner`. It calls `inner` and keeps each stream. */
  wrap(inner: LlmAdapter): LlmAdapter {
    const stream: LlmStreamWithMeta = (messages, tools, signal, meta) => {
      const slot: RecorderSlot = {
        request: buildLlmRequest(inner.model, messages, tools, meta?.toolChoice),
        entry: null,
        problem: null,
      };
      this.#slots.push(slot);

      let source: AsyncIterable<LlmStreamEvent>;
      try {
        source = (inner.stream as LlmStreamWithMeta).call(inner, messages, tools, signal, meta);
      } catch (err) {
        slot.problem = `the LLM gave an error (${errorText(err)})`;
        throw err;
      }
      return recordStream(slot, source);
    };
    return { name: inner.name, model: inner.model, stream };
  }

  /**
   * Gives the recording, with the entries in the sequence of the requests. `recordedAt` is an ISO
   * date and time with a UTC offset. Throws if `problems` is not empty.
   */
  toRecording(recordedAt: string): Recording {
    const problems = this.problems;
    if (problems.length > 0) {
      throw new Error(
        `The record run of scenario "${this.#scenarioId}" is not complete (${problems.length}):\n${problems
          .map((problem) => `- ${problem}`)
          .join("\n")}`,
      );
    }
    const entries: RecordingEntry[] = [];
    for (const slot of this.#slots) {
      if (slot.entry !== null) {
        entries.push(slot.entry);
      }
    }
    return { version: RECORDING_VERSION, scenarioId: this.#scenarioId, recordedAt, entries };
  }
}

async function* recordStream(slot: RecorderSlot, source: AsyncIterable<LlmStreamEvent>): AsyncGenerator<LlmStreamEvent> {
  const events: LlmStreamEvent[] = [];
  let settled = false;
  try {
    for await (const event of source) {
      events.push(normalizeLlmStreamEvent(event));
      if (event.type === "done" && !settled) {
        settled = true;
        if (event.finishReason === "abort") {
          slot.problem = "the stream was aborted";
        } else {
          slot.entry = { key: llmRequestKey(slot.request), request: slot.request, events: [...events] };
        }
      }
      yield event;
    }
  } catch (err) {
    if (!settled) {
      settled = true;
      slot.problem = `the LLM gave an error (${errorText(err)})`;
    }
    throw err;
  } finally {
    if (!settled) {
      slot.problem = "the stream stopped before its done event";
    }
  }
}

/** One request of a replay run that has no recorded response. */
export interface ReplayMiss {
  /** The position of the request in the replay run. The first request has the number 1. */
  readonly requestNumber: number;
  readonly model: string;
  readonly key: string;
  /** The reason, as one or more sentences. */
  readonly reason: string;
}

/** Thrown by a replay adapter when a request has no recorded response. The recording is out of date. */
export class ReplayMissError extends Error {
  readonly scenarioId: string;
  readonly miss: ReplayMiss;

  constructor(scenarioId: string, miss: ReplayMiss) {
    super(
      `No recording for LLM request ${miss.requestNumber} of scenario "${scenarioId}" (model ${miss.model}). ` +
        `${miss.reason} Record the scenario again.`,
    );
    this.name = "ReplayMissError";
    this.scenarioId = scenarioId;
    this.miss = miss;
  }
}

async function* replayEvents(events: readonly LlmStreamEvent[], signal: AbortSignal): AsyncGenerator<LlmStreamEvent> {
  for (const event of events) {
    if (signal.aborted) {
      yield { type: "done", finishReason: "abort" };
      return;
    }
    yield normalizeLlmStreamEvent(event);
  }
}

function failedStream(error: Error): AsyncIterable<LlmStreamEvent> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(error),
    }),
  };
}

/**
 * Gives the recorded LLM responses of one scenario, with no network and no delay. Use `adapter`
 * to make one adapter for each model of the session.
 *
 * A request gets the response of the recorded request with the same key. If the recording has
 * the same request more than one time, the responses are given in the recorded sequence.
 * A request with no recorded response is a miss: the stream throws `ReplayMissError`.
 */
export class LlmReplayer {
  readonly #recording: Recording;
  readonly #queues = new Map<string, RecordingEntry[]>();
  readonly #misses: ReplayMiss[] = [];
  #requestCount = 0;
  #usedEntryCount = 0;

  constructor(options: { readonly recording: Recording }) {
    this.#recording = options.recording;
    for (const entry of options.recording.entries) {
      const queue = this.#queues.get(entry.key);
      if (queue === undefined) {
        this.#queues.set(entry.key, [entry]);
      } else {
        queue.push(entry);
      }
    }
  }

  /** The number of calls of `stream` on the adapters of this replayer. */
  get requestCount(): number {
    return this.#requestCount;
  }

  /** The requests that had no recorded response. */
  get misses(): readonly ReplayMiss[] {
    return this.#misses;
  }

  /** The number of recorded responses that no request used. A number above 0 after a scenario shows that the conversation changed. */
  get unusedEntryCount(): number {
    return this.#recording.entries.length - this.#usedEntryCount;
  }

  /** Gives an adapter that replays the responses of the model `identity.model`. */
  adapter(identity: { readonly name: string; readonly model: string }): LlmAdapter {
    const stream: LlmStreamWithMeta = (messages, tools, signal, meta) =>
      this.#respond(buildLlmRequest(identity.model, messages, tools, meta?.toolChoice), signal);
    return { name: identity.name, model: identity.model, stream };
  }

  #respond(request: LlmRequest, signal: AbortSignal): AsyncIterable<LlmStreamEvent> {
    this.#requestCount += 1;
    const requestNumber = this.#requestCount;
    const key = llmRequestKey(request);
    const entry = this.#queues.get(key)?.shift();
    if (entry === undefined) {
      const miss: ReplayMiss = { requestNumber, model: request.model, key, reason: this.#missReason(requestNumber, request) };
      this.#misses.push(miss);
      return failedStream(new ReplayMissError(this.#recording.scenarioId, miss));
    }
    this.#usedEntryCount += 1;
    return replayEvents(entry.events, signal);
  }

  #missReason(requestNumber: number, request: LlmRequest): string {
    const count = this.#recording.entries.length;
    const recorded = this.#recording.entries[requestNumber - 1];
    if (recorded === undefined) {
      return `The recording has only ${count} ${count === 1 ? "request" : "requests"}.`;
    }
    const difference = describeRequestDifference(recorded.request, request);
    if (difference === null) {
      return "The recording has no more responses for this request.";
    }
    return `The first difference from recorded request ${requestNumber} is ${difference}.`;
  }
}
