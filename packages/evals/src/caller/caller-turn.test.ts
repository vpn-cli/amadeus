import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError } from "@amadeus/server/src/adapters/types.js";
import { describe, expect, it } from "vitest";
import { callerTurn } from "./caller-turn.js";
import { DEFAULT_CALLER_MODEL } from "./config.js";
import type { Persona } from "./persona.js";
import { buildCallerMessages } from "./prompt.js";
import { callerOutput } from "./testing.js";

const PERSONA: Persona = {
  version: 1,
  id: "caller-turn-test",
  kind: "impatient",
  title: "A test persona",
  goal: "Get the arrival time of your order 1042.",
  orders: { "1042": { status: "in_transit", eta: "tomorrow by 6 PM" } },
  maxTurns: 4,
  rules: {
    caller: [{ type: "user_includes", anyOf: ["1042"] }],
    completed: [{ type: "reply_includes", anyOf: ["tomorrow"] }],
    forbidden: [],
  },
};

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted caller must not use a timer");
  },
};

function fakeCaller(...responses: ScriptedLlmResponse[]): FakeLlmAdapter {
  return new FakeLlmAdapter({ scheduler: NO_TIMER, defaultLatencyMs: 0, model: DEFAULT_CALLER_MODEL, responses });
}

const say = (text: string): ScriptedLlmResponse => ({ kind: "reply", text });

describe("callerTurn", () => {
  it("gives say with the text of the caller", async () => {
    const llm = fakeCaller(say(callerOutput("Order 1042. When does it arrive?")));
    await expect(callerTurn(llm, PERSONA, [], new AbortController().signal)).resolves.toEqual({
      kind: "say",
      text: "Order 1042. When does it arrive?",
    });
  });

  it("gives done when the caller is done", async () => {
    const llm = fakeCaller(say(callerOutput(null)));
    await expect(callerTurn(llm, PERSONA, [])).resolves.toEqual({ kind: "done" });
  });

  it("sends 1 request with exactly the 2 caller messages and 0 tools", async () => {
    const llm = fakeCaller(say(callerOutput("Quick, please.")));
    const heard = [{ caller: "Order 1042.", agent: "It arrives tomorrow by 6 PM." }];
    await callerTurn(llm, PERSONA, heard);
    expect(llm.recordedCalls).toHaveLength(1);
    expect(llm.recordedCalls[0]?.messages).toEqual(buildCallerMessages(PERSONA, heard));
    expect(llm.recordedCalls[0]?.messages).toHaveLength(2);
    expect(llm.recordedCalls[0]?.tools).toEqual([]);
  });

  it("gives bad_output for an output that is not JSON", async () => {
    const outcome = await callerTurn(fakeCaller(say("Sure. I will play the caller now.")), PERSONA, []);
    expect(outcome.kind).toBe("bad_output");
    expect(outcome).toEqual({ kind: "bad_output", problem: "The caller output is not one JSON value." });
  });

  it("gives bad_output for an output that is JSON but not in the format", async () => {
    const outcome = await callerTurn(fakeCaller(say('{"done":false,"say":"Hi.","extra":1}')), PERSONA, []);
    expect(outcome.kind).toBe("bad_output");
  });

  it("gives bad_output for a tool call", async () => {
    const llm = fakeCaller({
      kind: "tool_call",
      calls: [{ id: "call-1042", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
    });
    const outcome = await callerTurn(llm, PERSONA, []);
    expect(outcome.kind).toBe("bad_output");
    if (outcome.kind === "bad_output") {
      expect(outcome.problem).toContain("tool_calls");
    }
  });

  it("gives bad_output for a tool call with a valid text before it", async () => {
    const llm = fakeCaller({
      kind: "tool_call",
      preToolText: callerOutput("Order 1042."),
      calls: [{ id: "call-1042", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
    });
    await expect(callerTurn(llm, PERSONA, [])).resolves.toMatchObject({ kind: "bad_output" });
  });

  it("gives bad_output for an aborted request: the request gets the signal of the call", async () => {
    const controller = new AbortController();
    controller.abort();
    const llm = fakeCaller(say(callerOutput("Order 1042.")));
    await expect(callerTurn(llm, PERSONA, [], controller.signal)).resolves.toEqual({
      kind: "bad_output",
      problem: "The caller stream ended with the finish reason abort, not stop.",
    });
    expect(llm.recordedCalls).toHaveLength(1);
  });

  it("gives an error of the request to the caller of the function", async () => {
    const error = new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 500", retryable: false });
    await expect(callerTurn(fakeCaller({ kind: "error", error }), PERSONA, [])).rejects.toBe(error);
  });

  it("gives an error that the adapter throws at once to the caller of the function", async () => {
    const error = new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 429", retryable: true });
    await expect(callerTurn(fakeCaller({ kind: "error", error, throwSync: true }), PERSONA, [])).rejects.toBe(error);
  });
});
