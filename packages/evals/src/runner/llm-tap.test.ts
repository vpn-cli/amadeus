import type { LlmAdapter, LlmMessage, LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { describe, expect, it } from "vitest";
import type { LlmStreamWithMeta } from "../replay/replay-llm.js";
import { LlmTap, parseToolArguments } from "./llm-tap.js";

const MODEL = "qwen/qwen3.8-27b";
const MESSAGES: readonly LlmMessage[] = [{ role: "user", content: "Where is order 1042?" }];

type Step = LlmStreamEvent | { readonly throws: Error };

function scripted(model: string, scripts: readonly (readonly Step[])[]): LlmAdapter & { readonly metas: unknown[] } {
  const queue = [...scripts];
  const metas: unknown[] = [];
  async function* run(script: readonly Step[]): AsyncGenerator<LlmStreamEvent> {
    for (const step of script) {
      if ("throws" in step) {
        throw step.throws;
      }
      yield step;
    }
  }
  const stream: LlmStreamWithMeta = (_messages, _tools, _signal, meta) => {
    metas.push(meta);
    return run(queue.shift() ?? []);
  };
  return { name: "scripted", model, stream, metas };
}

async function collect(adapter: LlmAdapter, meta?: { readonly toolChoice?: "auto" | "required" }): Promise<LlmStreamEvent[]> {
  const events: LlmStreamEvent[] = [];
  const stream = (adapter.stream as LlmStreamWithMeta).call(adapter, MESSAGES, [], new AbortController().signal, meta);
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

describe("parseToolArguments", () => {
  it.each<[string, string, Record<string, unknown>]>([
    ["a JSON object", '{"order_id":"1042","n":2}', { order_id: "1042", n: 2 }],
    ["empty text", "  ", {}],
    ["text that is not JSON", "{order_id", {}],
    ["a JSON array", '["1042"]', {}],
    ["a JSON string", '"1042"', {}],
    ["JSON null", "null", {}],
  ])("reads %s", (_label, argumentsJson, expected) => {
    expect(parseToolArguments(argumentsJson)).toEqual(expected);
  });
});

describe("LlmTap", () => {
  it("gives an adapter with the name and the model of the wrapped adapter", () => {
    const adapter = new LlmTap().wrap(scripted(MODEL, []));

    expect(adapter.name).toBe("scripted");
    expect(adapter.model).toBe(MODEL);
  });

  it("sends the events and the 4th argument on unchanged", async () => {
    const events: readonly LlmStreamEvent[] = [
      { type: "token", text: "It arrives" },
      { type: "token", text: " tomorrow." },
      { type: "done", finishReason: "stop" },
    ];
    const inner = scripted(MODEL, [events]);
    const meta = { toolChoice: "required" } as const;

    expect(await collect(new LlmTap().wrap(inner), meta)).toEqual(events);
    expect(inner.metas).toEqual([meta]);
    expect(inner.metas[0]).toBe(meta);
  });

  it("keeps the text, the tool calls and the finish reason of each request", async () => {
    const tap = new LlmTap();
    const adapter = tap.wrap(
      scripted(MODEL, [
        [
          { type: "token", text: "Let me check." },
          { type: "tool_call", id: "call_1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' },
          { type: "done", finishReason: "tool_calls" },
        ],
        [
          { type: "token", text: "It arrives" },
          { type: "token", text: " tomorrow." },
          { type: "done", finishReason: "stop" },
        ],
      ]),
    );

    await collect(adapter);
    await collect(adapter);

    expect(tap.takeRequests()).toEqual([
      {
        model: MODEL,
        text: "Let me check.",
        toolCalls: [{ name: "get_order_status", args: { order_id: "1042" } }],
        finishReason: "tool_calls",
        error: null,
      },
      { model: MODEL, text: "It arrives tomorrow.", toolCalls: [], finishReason: "stop", error: null },
    ]);
  });

  it("forgets the requests after takeRequests", async () => {
    const tap = new LlmTap();
    const adapter = tap.wrap(scripted(MODEL, [[{ type: "done", finishReason: "stop" }]]));

    await collect(adapter);

    expect(tap.takeRequests()).toHaveLength(1);
    expect(tap.takeRequests()).toEqual([]);
  });

  it("keeps the requests of two adapters in the sequence of their start", async () => {
    const tap = new LlmTap();
    const first = tap.wrap(scripted(MODEL, [[{ type: "done", finishReason: "stop" }]]));
    const second = tap.wrap(scripted("openai/gpt-oss-120b", [[{ type: "done", finishReason: "stop" }]]));

    await collect(second);
    await collect(first);

    expect(tap.takeRequests().map((request) => request.model)).toEqual(["openai/gpt-oss-120b", MODEL]);
  });

  it("keeps the error of a request, and gives the same error to the reader", async () => {
    const error = new Error("HTTP 429");
    const tap = new LlmTap();
    const adapter = tap.wrap(scripted(MODEL, [[{ type: "token", text: "It" }, { throws: error }]]));

    await expect(collect(adapter)).rejects.toBe(error);

    expect(tap.takeRequests()).toEqual([{ model: MODEL, text: "It", toolCalls: [], finishReason: null, error: "HTTP 429" }]);
  });

  it("keeps an error that the wrapped adapter throws before the stream starts", () => {
    const error = new Error("no connection");
    const tap = new LlmTap();
    const adapter = tap.wrap({
      name: "broken",
      model: MODEL,
      stream: () => {
        throw error;
      },
    });

    expect(() => adapter.stream(MESSAGES, [], new AbortController().signal)).toThrow(error);
    expect(tap.takeRequests()).toEqual([{ model: MODEL, text: "", toolCalls: [], finishReason: null, error: "no connection" }]);
  });

  it("keeps the finish reason of an aborted stream", async () => {
    const tap = new LlmTap();
    const adapter = tap.wrap(scripted(MODEL, [[{ type: "token", text: "It" }, { type: "done", finishReason: "abort" }]]));

    await collect(adapter);

    expect(tap.takeRequests()[0]?.finishReason).toBe("abort");
  });
});
