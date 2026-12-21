import type { LlmAdapter, LlmMessage, LlmStreamEvent, ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRecording, type Recording, type RecordingEntry, serializeRecording } from "./recording-store.js";
import { LlmRecorder, LlmReplayer, ReplayMissError } from "./replay-llm.js";
import { buildLlmRequest, llmRequestKey, type LlmRequest } from "./request-key.js";

const MODEL = "qwen/qwen3.8-27b";
const OTHER_MODEL = "openai/gpt-oss-120b";
const SCENARIO_ID = "order-status-basic";
const RECORDED_AT = "2026-12-22T10:00:00.000Z";

const TOOLS: readonly ToolDefinition[] = [
  {
    name: "get_order_status",
    description: "Gives the status of one order.",
    parametersJsonSchema: { type: "object", properties: { order_id: { type: "string" } } },
  },
];

const FIRST: readonly LlmMessage[] = [
  { role: "system", content: "You are a voice agent." },
  { role: "user", content: "Where is order 1042?" },
];

const SECOND: readonly LlmMessage[] = [
  ...FIRST,
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
  },
  { role: "tool", content: '{"status":"in_transit"}', tool_call_id: "call_1" },
];

const TOOL_CALL_EVENTS: readonly LlmStreamEvent[] = [
  { type: "tool_call", id: "call_1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' },
  { type: "done", finishReason: "tool_calls", usage: { promptTokens: 410, completionTokens: 21 } },
];

const REPLY_EVENTS: readonly LlmStreamEvent[] = [
  { type: "token", text: "It arrives" },
  { type: "token", text: " tomorrow." },
  { type: "done", finishReason: "stop" },
];

const OTHER_REPLY_EVENTS: readonly LlmStreamEvent[] = [
  { type: "token", text: "Tomorrow by 6 PM." },
  { type: "done", finishReason: "stop" },
];

type ScriptStep = LlmStreamEvent | { readonly throws: Error };

/** The call that the session runtime makes: `stream` with a 4th argument. */
type RuntimeStream = (
  messages: readonly LlmMessage[],
  tools: readonly ToolDefinition[],
  signal: AbortSignal,
  meta?: Readonly<Record<string, unknown>>,
) => AsyncIterable<LlmStreamEvent>;

interface ScriptedCall {
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly signal: AbortSignal;
  readonly meta: unknown;
}

/** An adapter that gives one script for each call, and keeps the arguments of each call. */
class ScriptedLlm implements LlmAdapter {
  readonly name = "scripted";
  readonly model: string;
  readonly calls: ScriptedCall[] = [];
  closedStreams = 0;
  readonly #scripts: (readonly ScriptStep[])[];

  constructor(model: string, scripts: readonly (readonly ScriptStep[])[]) {
    this.model = model;
    this.#scripts = [...scripts];
  }

  stream(
    messages: readonly LlmMessage[],
    tools: readonly ToolDefinition[],
    signal: AbortSignal,
    meta?: unknown,
  ): AsyncIterable<LlmStreamEvent> {
    this.calls.push({ messages, tools, signal, meta });
    return this.#run(this.#scripts.shift() ?? REPLY_EVENTS);
  }

  async *#run(script: readonly ScriptStep[]): AsyncGenerator<LlmStreamEvent> {
    try {
      for (const step of script) {
        if ("throws" in step) {
          throw step.throws;
        }
        yield step;
      }
    } finally {
      this.closedStreams += 1;
    }
  }
}

function streamOf(
  adapter: LlmAdapter,
  messages: readonly LlmMessage[],
  meta?: Readonly<Record<string, unknown>>,
  signal: AbortSignal = new AbortController().signal,
): AsyncIterable<LlmStreamEvent> {
  return (adapter.stream as RuntimeStream).call(adapter, messages, TOOLS, signal, meta);
}

async function collect(stream: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const events: LlmStreamEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function entry(request: LlmRequest, events: readonly LlmStreamEvent[]): RecordingEntry {
  return { key: llmRequestKey(request), request, events };
}

function recordingOf(...entries: readonly RecordingEntry[]): Recording {
  return { version: 1, scenarioId: SCENARIO_ID, recordedAt: RECORDED_AT, entries };
}

const FIRST_ENTRY = entry(buildLlmRequest(MODEL, FIRST, TOOLS), TOOL_CALL_EVENTS);
const SECOND_ENTRY = entry(buildLlmRequest(MODEL, SECOND, TOOLS), REPLY_EVENTS);

describe("LlmRecorder", () => {
  it("gives an adapter with the name and the model of the wrapped adapter", () => {
    const adapter = new LlmRecorder({ scenarioId: SCENARIO_ID }).wrap(new ScriptedLlm(MODEL, []));

    expect(adapter.name).toBe("scripted");
    expect(adapter.model).toBe(MODEL);
  });

  it("sends the events on unchanged, and gives its arguments to the wrapped adapter", async () => {
    const inner = new ScriptedLlm(MODEL, [REPLY_EVENTS]);
    const adapter = new LlmRecorder({ scenarioId: SCENARIO_ID }).wrap(inner);
    const controller = new AbortController();
    const meta = { turnId: 7, reqGen: 1, purpose: "initial", toolChoice: "required" };

    const events = await collect(streamOf(adapter, FIRST, meta, controller.signal));

    expect(events).toEqual(REPLY_EVENTS);
    expect(events[0]).toBe(REPLY_EVENTS[0]);
    expect(inner.calls).toHaveLength(1);
    expect(inner.calls[0]?.messages).toBe(FIRST);
    expect(inner.calls[0]?.tools).toBe(TOOLS);
    expect(inner.calls[0]?.signal).toBe(controller.signal);
    expect(inner.calls[0]?.meta).toBe(meta);
  });

  it("keeps each complete stream, in the sequence of the requests", async () => {
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(new ScriptedLlm(MODEL, [TOOL_CALL_EVENTS, REPLY_EVENTS]));

    await collect(streamOf(adapter, FIRST));
    await collect(streamOf(adapter, SECOND));

    const recording = recorder.toRecording(RECORDED_AT);
    expect(recording).toEqual(recordingOf(FIRST_ENTRY, SECOND_ENTRY));
    expect(parseRecording(JSON.parse(serializeRecording(recording)))).toEqual({ ok: true, recording });
    expect(recorder.requestCount).toBe(2);
    expect(recorder.problems).toEqual([]);
  });

  it("uses the tool choice of the 4th argument, and auto if there is none", async () => {
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(new ScriptedLlm(MODEL, []));

    await collect(streamOf(adapter, FIRST, { toolChoice: "required" }));
    await collect(streamOf(adapter, FIRST, { turnId: 1 }));
    await collect(streamOf(adapter, FIRST));

    const choices = recorder.toRecording(RECORDED_AT).entries.map((item) => item.request.toolChoice);
    expect(choices).toEqual(["required", "auto", "auto"]);
  });

  it("keeps a copy of the request, so a later change to the messages has no effect", async () => {
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(new ScriptedLlm(MODEL, [TOOL_CALL_EVENTS]));
    const messages: LlmMessage[] = [...FIRST];

    await collect(streamOf(adapter, messages));
    messages.push({ role: "user", content: "One more message." });

    expect(recorder.toRecording(RECORDED_AT)).toEqual(recordingOf(FIRST_ENTRY));
  });

  it("keeps the streams of two adapters in one recording", async () => {
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const primary = recorder.wrap(new ScriptedLlm(MODEL, [REPLY_EVENTS]));
    const fallback = recorder.wrap(new ScriptedLlm(OTHER_MODEL, [OTHER_REPLY_EVENTS]));

    await collect(streamOf(fallback, FIRST));
    await collect(streamOf(primary, FIRST));

    expect(recorder.toRecording(RECORDED_AT).entries).toEqual([
      entry(buildLlmRequest(OTHER_MODEL, FIRST, TOOLS), OTHER_REPLY_EVENTS),
      entry(buildLlmRequest(MODEL, FIRST, TOOLS), REPLY_EVENTS),
    ]);
  });

  it("keeps a stream when the reader stops at the done event", async () => {
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(new ScriptedLlm(MODEL, [TOOL_CALL_EVENTS]));

    for await (const event of streamOf(adapter, FIRST)) {
      if (event.type === "done") {
        break;
      }
    }

    expect(recorder.problems).toEqual([]);
    expect(recorder.toRecording(RECORDED_AT)).toEqual(recordingOf(FIRST_ENTRY));
  });

  it("reports an error of the LLM, and gives the same error to the reader", async () => {
    const error = new Error("rate limit");
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(new ScriptedLlm(MODEL, [[{ type: "token", text: "It" }, { throws: error }]]));

    await expect(collect(streamOf(adapter, FIRST))).rejects.toBe(error);

    expect(recorder.problems).toEqual([`Request 1 (${MODEL}): the LLM gave an error (rate limit).`]);
    expect(() => recorder.toRecording(RECORDED_AT)).toThrow(
      `The record run of scenario "${SCENARIO_ID}" is not complete (1):\n- Request 1 (${MODEL}): the LLM gave an error (rate limit).`,
    );
  });

  it("reports an error that the wrapped adapter throws before the stream starts", () => {
    const error = new Error("no connection");
    const inner: LlmAdapter = {
      name: "broken",
      model: MODEL,
      stream: () => {
        throw error;
      },
    };
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(inner);

    expect(() => streamOf(adapter, FIRST)).toThrow(error);
    expect(recorder.problems).toEqual([`Request 1 (${MODEL}): the LLM gave an error (no connection).`]);
  });

  it("reports a stream that the reader stops before the done event, and closes the wrapped stream", async () => {
    const inner = new ScriptedLlm(MODEL, [REPLY_EVENTS]);
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(inner);

    for await (const event of streamOf(adapter, FIRST)) {
      if (event.type === "token") {
        break;
      }
    }

    expect(recorder.problems).toEqual([`Request 1 (${MODEL}): the stream stopped before its done event.`]);
    expect(inner.closedStreams).toBe(1);
  });

  it("reports an aborted stream, and sends its events on", async () => {
    const aborted: readonly LlmStreamEvent[] = [
      { type: "token", text: "It" },
      { type: "done", finishReason: "abort" },
    ];
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(new ScriptedLlm(MODEL, [aborted]));

    expect(await collect(streamOf(adapter, FIRST))).toEqual(aborted);
    expect(recorder.problems).toEqual([`Request 1 (${MODEL}): the stream was aborted.`]);
  });

  it("reports a stream that ends with no done event", async () => {
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(new ScriptedLlm(MODEL, [[{ type: "token", text: "It" }]]));

    await collect(streamOf(adapter, FIRST));

    expect(recorder.problems).toEqual([`Request 1 (${MODEL}): the stream stopped before its done event.`]);
  });

  it("reports a stream that was not read", () => {
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(new ScriptedLlm(MODEL, [REPLY_EVENTS]));

    streamOf(adapter, FIRST);

    expect(recorder.requestCount).toBe(1);
    expect(recorder.problems).toEqual([`Request 1 (${MODEL}): the stream was not read.`]);
  });

  it("gives the number of the request in each problem", async () => {
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const adapter = recorder.wrap(new ScriptedLlm(MODEL, [TOOL_CALL_EVENTS, [{ throws: new Error("HTTP 429") }], []]));

    await collect(streamOf(adapter, FIRST));
    await expect(collect(streamOf(adapter, SECOND))).rejects.toThrow("HTTP 429");
    await collect(streamOf(adapter, SECOND));

    expect(recorder.problems).toEqual([
      `Request 2 (${MODEL}): the LLM gave an error (HTTP 429).`,
      `Request 3 (${MODEL}): the stream stopped before its done event.`,
    ]);
  });
});

describe("LlmReplayer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives an adapter with the given name and model", () => {
    const adapter = new LlmReplayer({ recording: recordingOf() }).adapter({ name: "groq", model: MODEL });

    expect(adapter.name).toBe("groq");
    expect(adapter.model).toBe(MODEL);
  });

  it("gives the recorded events after a record run and a write and a read of the file text", async () => {
    const recorder = new LlmRecorder({ scenarioId: SCENARIO_ID });
    const live = recorder.wrap(new ScriptedLlm(MODEL, [TOOL_CALL_EVENTS, REPLY_EVENTS]));
    const liveEvents = [await collect(streamOf(live, FIRST)), await collect(streamOf(live, SECOND))];
    const parsed = parseRecording(JSON.parse(serializeRecording(recorder.toRecording(RECORDED_AT))));
    if (!parsed.ok) {
      throw new Error(parsed.issues.join("\n"));
    }

    const replayer = new LlmReplayer({ recording: parsed.recording });
    const adapter = replayer.adapter({ name: "scripted", model: MODEL });
    const replayEvents = [await collect(streamOf(adapter, FIRST)), await collect(streamOf(adapter, SECOND))];

    expect(replayEvents).toEqual(liveEvents);
    expect(replayer.requestCount).toBe(2);
    expect(replayer.misses).toEqual([]);
    expect(replayer.unusedEntryCount).toBe(0);
  });

  it("finds the response by the request, not by the sequence of the requests", async () => {
    const adapter = new LlmReplayer({ recording: recordingOf(FIRST_ENTRY, SECOND_ENTRY) }).adapter({ name: "groq", model: MODEL });

    expect(await collect(streamOf(adapter, SECOND))).toEqual(REPLY_EVENTS);
    expect(await collect(streamOf(adapter, FIRST))).toEqual(TOOL_CALL_EVENTS);
  });

  it("gives the responses of a repeated request in the recorded sequence", async () => {
    const repeated = entry(buildLlmRequest(MODEL, SECOND, TOOLS), OTHER_REPLY_EVENTS);
    const adapter = new LlmReplayer({ recording: recordingOf(SECOND_ENTRY, repeated) }).adapter({ name: "groq", model: MODEL });

    expect(await collect(streamOf(adapter, SECOND))).toEqual(REPLY_EVENTS);
    expect(await collect(streamOf(adapter, SECOND))).toEqual(OTHER_REPLY_EVENTS);
  });

  it("gives each model its responses when two adapters use one replayer", async () => {
    const otherEntry = entry(buildLlmRequest(OTHER_MODEL, FIRST, TOOLS), OTHER_REPLY_EVENTS);
    const replayer = new LlmReplayer({ recording: recordingOf(FIRST_ENTRY, otherEntry) });

    expect(await collect(streamOf(replayer.adapter({ name: "groq", model: OTHER_MODEL }), FIRST))).toEqual(OTHER_REPLY_EVENTS);
    expect(await collect(streamOf(replayer.adapter({ name: "groq", model: MODEL }), FIRST))).toEqual(TOOL_CALL_EVENTS);
    expect(replayer.unusedEntryCount).toBe(0);
  });

  it("counts the recorded responses that no request used", async () => {
    const replayer = new LlmReplayer({ recording: recordingOf(FIRST_ENTRY, SECOND_ENTRY) });
    const adapter = replayer.adapter({ name: "groq", model: MODEL });

    expect(replayer.unusedEntryCount).toBe(2);
    await collect(streamOf(adapter, FIRST));
    expect(replayer.unusedEntryCount).toBe(1);
  });

  it("throws ReplayMissError when the stream is read, and names the first difference", async () => {
    const replayer = new LlmReplayer({ recording: recordingOf(FIRST_ENTRY, SECOND_ENTRY) });
    const adapter = replayer.adapter({ name: "groq", model: MODEL });
    const changedPrompt: readonly LlmMessage[] = [{ role: "system", content: "A new prompt." }, ...FIRST.slice(1)];

    const stream = streamOf(adapter, changedPrompt);
    const error: unknown = await collect(stream).catch((err: unknown) => err);

    const reason = "The first difference from recorded request 1 is message 0 (system).";
    expect(error).toBeInstanceOf(ReplayMissError);
    expect((error as ReplayMissError).message).toBe(
      `No recording for LLM request 1 of scenario "${SCENARIO_ID}" (model ${MODEL}). ${reason} Record the scenario again.`,
    );
    expect((error as ReplayMissError).scenarioId).toBe(SCENARIO_ID);
    expect(replayer.misses).toEqual([
      { requestNumber: 1, model: MODEL, key: llmRequestKey(buildLlmRequest(MODEL, changedPrompt, TOOLS)), reason },
    ]);
    expect((error as ReplayMissError).miss).toEqual(replayer.misses[0]);
    expect(replayer.requestCount).toBe(1);
    expect(replayer.unusedEntryCount).toBe(2);
  });

  it.each<[string, string, Readonly<Record<string, unknown>> | undefined, string]>([
    ["another tool choice", MODEL, { toolChoice: "required" }, 'the tool choice (recorded "auto", now "required")'],
    ["another model", OTHER_MODEL, undefined, `the model (recorded "${MODEL}", now "${OTHER_MODEL}")`],
  ])("names %s as the difference", async (_label, model, meta, difference) => {
    const replayer = new LlmReplayer({ recording: recordingOf(FIRST_ENTRY) });

    await expect(collect(streamOf(replayer.adapter({ name: "groq", model }), FIRST, meta))).rejects.toThrow(ReplayMissError);

    expect(replayer.misses[0]?.reason).toBe(`The first difference from recorded request 1 is ${difference}.`);
  });

  it("reports a request above the number of recorded requests", async () => {
    const replayer = new LlmReplayer({ recording: recordingOf(FIRST_ENTRY) });
    const adapter = replayer.adapter({ name: "groq", model: MODEL });

    await collect(streamOf(adapter, FIRST));
    await expect(collect(streamOf(adapter, SECOND))).rejects.toThrow(
      `No recording for LLM request 2 of scenario "${SCENARIO_ID}" (model ${MODEL}). The recording has only 1 request. Record the scenario again.`,
    );
  });

  it("reports a repeated request that has no more recorded responses", async () => {
    const replayer = new LlmReplayer({ recording: recordingOf(SECOND_ENTRY, FIRST_ENTRY) });
    const adapter = replayer.adapter({ name: "groq", model: MODEL });

    await collect(streamOf(adapter, FIRST));
    await expect(collect(streamOf(adapter, FIRST))).rejects.toThrow(ReplayMissError);

    expect(replayer.misses.map((miss) => miss.reason)).toEqual(["The recording has no more responses for this request."]);
  });

  it("reports a miss of an empty recording", async () => {
    const replayer = new LlmReplayer({ recording: recordingOf() });

    await expect(collect(streamOf(replayer.adapter({ name: "groq", model: MODEL }), FIRST))).rejects.toThrow(
      "The recording has only 0 requests.",
    );
  });

  it("keeps a miss also when the stream is not read", () => {
    const replayer = new LlmReplayer({ recording: recordingOf(FIRST_ENTRY) });

    streamOf(replayer.adapter({ name: "groq", model: MODEL }), SECOND);

    expect(replayer.misses).toHaveLength(1);
  });

  it("gives only an abort event if the signal is aborted before the stream starts", async () => {
    const adapter = new LlmReplayer({ recording: recordingOf(SECOND_ENTRY) }).adapter({ name: "groq", model: MODEL });
    const controller = new AbortController();
    controller.abort();

    expect(await collect(streamOf(adapter, SECOND, undefined, controller.signal))).toEqual([
      { type: "done", finishReason: "abort" },
    ]);
  });

  it("stops with an abort event if the signal is aborted in the stream", async () => {
    const adapter = new LlmReplayer({ recording: recordingOf(SECOND_ENTRY) }).adapter({ name: "groq", model: MODEL });
    const controller = new AbortController();
    const events: LlmStreamEvent[] = [];

    for await (const event of streamOf(adapter, SECOND, undefined, controller.signal)) {
      events.push(event);
      controller.abort();
    }

    expect(events).toEqual([REPLY_EVENTS[0], { type: "done", finishReason: "abort" }]);
  });

  it("gives copies of the events, so a reader cannot change the recording", async () => {
    const recording = recordingOf(SECOND_ENTRY);
    const first = await collect(streamOf(new LlmReplayer({ recording }).adapter({ name: "groq", model: MODEL }), SECOND));
    (first[0] as { text: string }).text = "changed";

    const second = await collect(streamOf(new LlmReplayer({ recording }).adapter({ name: "groq", model: MODEL }), SECOND));

    expect(second).toEqual(REPLY_EVENTS);
  });

  it("uses no timer, so the stream has no delay", async () => {
    vi.useFakeTimers();
    const adapter = new LlmReplayer({ recording: recordingOf(SECOND_ENTRY) }).adapter({ name: "groq", model: MODEL });

    const events = await collect(streamOf(adapter, SECOND));

    expect(events).toEqual(REPLY_EVENTS);
    expect(vi.getTimerCount()).toBe(0);
  });
});
