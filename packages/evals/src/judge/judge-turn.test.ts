import type { LlmAdapter, LlmMessage, LlmStreamEvent, ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { describe, expect, it } from "vitest";
import { DEFAULT_JUDGE_MODEL } from "./config.js";
import { judgeTurn } from "./judge-turn.js";
import { buildJudgeMessages, type JudgeInput } from "./prompt.js";
import { judgeOutput, scriptedJudge } from "./testing.js";

const INPUT: JudgeInput = {
  user: "Where is my order 1042?",
  reply: "Your order 1042 is in transit.",
  toolResults: [{ name: "get_order_status", args: { order_id: "1042" }, resultJson: '{"status":"in_transit"}', ok: true }],
  earlierToolResults: [],
};

interface Call {
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly ToolDefinition[];
}

/** An adapter that gives `events` (or throws `events`) for each call. */
function eventAdapter(events: readonly LlmStreamEvent[] | Error): LlmAdapter & { readonly calls: Call[] } {
  const calls: Call[] = [];
  return {
    name: "test-judge",
    model: DEFAULT_JUDGE_MODEL,
    calls,
    stream(messages, tools) {
      calls.push({ messages, tools });
      return (async function* (): AsyncGenerator<LlmStreamEvent> {
        if (events instanceof Error) {
          throw events;
        }
        yield* events;
      })();
    },
  };
}

describe("judgeTurn", () => {
  it("gives the verdict of a complete output in the strict format", async () => {
    const adapter = eventAdapter([
      { type: "token", text: '{"reason":"The reply gives the status ' },
      { type: "token", text: 'of the tool result.","verdict":"faithful"}' },
      { type: "done", finishReason: "stop" },
    ]);
    expect(await judgeTurn(adapter, INPUT)).toEqual({
      kind: "verdict",
      verdict: "faithful",
      reason: "The reply gives the status of the tool result.",
    });

    const notFaithful = scriptedJudge(() => judgeOutput("not_faithful", "The reply says delivered."));
    expect(await judgeTurn(notFaithful, INPUT)).toEqual({
      kind: "verdict",
      verdict: "not_faithful",
      reason: "The reply says delivered.",
    });
  });

  it("gives bad_output for text that is not the strict format", async () => {
    for (const text of [
      "The reply is faithful.",
      "",
      '```json\n{"reason":"It agrees.","verdict":"faithful"}\n```',
      '{"reason":"It agrees.","verdict":"faithful","score":1}',
      '{"reason":"It agrees.","verdict":"yes"}',
    ]) {
      const result = await judgeTurn(scriptedJudge(() => text), INPUT);
      expect(result.kind).toBe("bad_output");
      if (result.kind === "bad_output") {
        expect(result.problem.trim()).not.toBe("");
      }
    }
  });

  it("gives bad_output for a stream that ends with the finish reason length", async () => {
    const adapter = eventAdapter([
      { type: "token", text: judgeOutput("faithful") },
      { type: "done", finishReason: "length" },
    ]);
    const result = await judgeTurn(adapter, INPUT);
    expect(result).toEqual({ kind: "bad_output", problem: expect.stringContaining("length") as unknown });

    const noDone = eventAdapter([{ type: "token", text: judgeOutput("faithful") }]);
    expect((await judgeTurn(noDone, INPUT)).kind).toBe("bad_output");

    const aborted = eventAdapter([
      { type: "token", text: judgeOutput("faithful") },
      { type: "done", finishReason: "abort" },
    ]);
    expect((await judgeTurn(aborted, INPUT)).kind).toBe("bad_output");
  });

  it("gives bad_output for a stream with a tool call", async () => {
    const adapter = eventAdapter([
      { type: "token", text: judgeOutput("faithful") },
      { type: "tool_call", id: "call-1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' },
      { type: "done", finishReason: "stop" },
    ]);
    expect((await judgeTurn(adapter, INPUT)).kind).toBe("bad_output");
  });

  it("sends one request with the judge messages and no tools", async () => {
    const adapter = scriptedJudge(() => judgeOutput("faithful"));
    await judgeTurn(adapter, INPUT);
    expect(adapter.recordedCalls).toHaveLength(1);
    expect(adapter.recordedCalls[0]?.messages).toEqual(buildJudgeMessages(INPUT));
    expect(adapter.recordedCalls[0]?.tools).toEqual([]);
    expect(adapter.recordedCalls[0]?.model).toBe(DEFAULT_JUDGE_MODEL);
  });

  it("throws the error of the stream", async () => {
    const adapter = eventAdapter(new Error("503 service unavailable"));
    await expect(judgeTurn(adapter, INPUT)).rejects.toThrow("503 service unavailable");
    expect(adapter.calls).toHaveLength(1);
  });
});
