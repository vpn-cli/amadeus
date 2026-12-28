import { FakeLlmAdapter } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import type { Scenario } from "../scenario.js";
import { finalReplyOf, runScenario, type TurnRun } from "./run-scenario.js";

// Rule G34 of the server sends the request of a cut reply again one time. The graded reply must have
// only the text that the caller got. Each LLM is a FakeLlmAdapter with scripted responses.

const CUT = "That's not an order number from";
const CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };
const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

async function runTurn(replies: readonly string[]): Promise<TurnRun> {
  const scenario: Scenario = {
    version: 1,
    id: "cut-reply",
    title: "One user turn",
    tags: ["test"],
    turns: [{ user: "Oh, yes.", checks: [{ type: "no_tool_call", name: "get_order_status" }] }],
  };
  const llm = new FakeLlmAdapter({
    scheduler: NO_TIMER,
    defaultLatencyMs: 0,
    responses: replies.map((text) => ({ kind: "reply", text })),
  });
  const run = await runScenario(scenario, { llmAdapters: [llm], config: CONFIG });
  return run.turns[0]!;
}

describe("graded reply of a turn with a cut reply (G34)", () => {
  it.each([
    { name: "a cut reply, then a good reply", replies: [CUT, "Which order do you mean?"], reply: "Which order do you mean?" },
    { name: "2 cut replies: the caller gets the error clip", replies: [CUT, "That's"], reply: "" },
    { name: "a complete reply", replies: ["Which order do you mean?"], reply: "Which order do you mean?" },
  ])("$name", async ({ replies, reply }) => {
    const turn = await runTurn(replies);
    expect(turn.llmRequests.map((request) => request.text)).toEqual(replies);
    expect(turn.result).toEqual({ reply, toolCalls: [] });
    expect(turn.agentText).toBe(reply);
    expect(finalReplyOf(turn.llmRequests)).toBe(reply === "" ? null : reply);
  });
});
