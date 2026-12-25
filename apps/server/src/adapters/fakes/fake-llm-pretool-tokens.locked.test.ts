// Locked test of S5 (run 20261225-0458-evalfix): the FakeLlmAdapter option preToolTokens.
// The verifier wrote this file from the plan, before the code. Do not change it.
import { describe, expect, it } from "vitest";
import type { LlmStreamEvent } from "../types.js";
import { FakeLlmAdapter } from "./fake-llm.js";

const NO_TIMER = { schedule: () => () => {} };

describe("FakeLlmAdapter preToolTokens (G29)", () => {
  it("sends one token event for each entry before the tool call, and does not use preToolText", async () => {
    const llm = new FakeLlmAdapter({
      scheduler: NO_TIMER,
      defaultLatencyMs: 0,
      responses: [
        {
          kind: "tool_call",
          preToolTokens: ["No", " worries", "!"],
          preToolText: "Not sent.",
          calls: [{ id: "call_1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
        },
      ],
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of llm.stream([{ role: "user", content: "Hi" }], [], new AbortController().signal)) {
      events.push(ev);
    }

    expect(events.map((ev) => ev.type)).toEqual(["token", "token", "token", "tool_call", "done"]);
    expect(events.slice(0, 3)).toEqual([
      { type: "token", text: "No" },
      { type: "token", text: " worries" },
      { type: "token", text: "!" },
    ]);
    expect(events[3]).toEqual({
      type: "tool_call",
      id: "call_1",
      name: "get_order_status",
      argumentsJson: '{"order_id":"1042"}',
    });
    expect(events[4]).toMatchObject({ type: "done", finishReason: "tool_calls" });
  });

  it("keeps preToolText as one token event when preToolTokens is not given", async () => {
    const llm = new FakeLlmAdapter({
      scheduler: NO_TIMER,
      defaultLatencyMs: 0,
      responses: [
        {
          kind: "tool_call",
          preToolText: "Let me check.",
          calls: [{ id: "call_2", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
        },
      ],
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of llm.stream([{ role: "user", content: "Hi" }], [], new AbortController().signal)) {
      events.push(ev);
    }

    expect(events.map((ev) => ev.type)).toEqual(["token", "tool_call", "done"]);
    expect(events[0]).toEqual({ type: "token", text: "Let me check." });
  });
});
