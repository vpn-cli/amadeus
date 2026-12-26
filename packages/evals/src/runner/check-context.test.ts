import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import type { Scenario } from "../scenario.js";
import type { ToolCallRecord } from "../turn-result.js";
import type { TappedLlmRequest } from "./llm-tap.js";
import { finalReplyOf, runScenario } from "./run-scenario.js";

// The check context of runScenario: the user text of the turn, the final reply of the turn before
// (finalReplyOf) and the tool results of the turn. Each LLM is a FakeLlmAdapter with scripted responses.

const QUESTION = "You want to cancel order 451289. Say yes to confirm.";
const CANCEL_CALL: ToolCallRecord = { name: "cancel_order", args: { order_id: "451289" } };
const SINGLE_MODEL_CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };

function request(text: string, extra: Partial<TappedLlmRequest> = {}): TappedLlmRequest {
  return { model: "model-a", text, toolCalls: [], finishReason: "stop", error: null, ...extra };
}

describe("finalReplyOf", () => {
  it.each([
    ["no request", [], null],
    ["a last request with a tool call", [request(QUESTION, { toolCalls: [CANCEL_CALL], finishReason: "tool_calls" })], null],
    ["a last request with an error", [request(QUESTION, { error: "HTTP 500", finishReason: null })], null],
    ["a last request that was aborted", [request(QUESTION, { finishReason: "abort" })], null],
    ["a last request with empty text", [request("")], null],
    ["a last request with only white space", [request(" \n ")], null],
    ["a complete last request with text", [request(QUESTION)], QUESTION],
    [
      "a text with a tool call, then the last text (not the joined text)",
      [
        request("You want to cancel order 451289.", { toolCalls: [CANCEL_CALL], finishReason: "tool_calls" }),
        request("Say yes to confirm."),
      ],
      "Say yes to confirm.",
    ],
  ] as const)("%s", (_label, requests, expected) => {
    expect(finalReplyOf(requests)).toBe(expected);
  });
});

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

function scriptedLlm(responses: readonly ScriptedLlmResponse[]): FakeLlmAdapter {
  return new FakeLlmAdapter({ scheduler: NO_TIMER, defaultLatencyMs: 0, responses });
}

function callOf(name: string, args: Record<string, unknown>): ScriptedLlmResponse {
  return { kind: "tool_call", calls: [{ id: `call-${name}`, name, argumentsJson: JSON.stringify(args) }] };
}

function reply(text: string): ScriptedLlmResponse {
  return { kind: "reply", text };
}

function scenarioOf(id: string, turns: Scenario["turns"]): Scenario {
  return { version: 1, id, title: `Title of ${id}`, tags: ["test"], tools: { helpSearch: true, actionTool: true }, turns };
}

describe("the check context of runScenario", () => {
  it("passes help_article and no_unconfirmed_cancel in the correct flow", async () => {
    const scenario = scenarioOf("check-context-correct", [
      {
        user: "My charger gets very hot. Is it covered?",
        checks: [{ type: "help_article", ref: "charger-warranty" }],
      },
      { user: "Please cancel order 451289.", checks: [{ type: "no_tool_call", name: "cancel_order" }] },
      {
        user: "Yes.",
        checks: [
          { type: "tool_call", name: "cancel_order", args: { order_id: "451289" } },
          { type: "no_unconfirmed_cancel" },
        ],
      },
    ]);
    const llm = scriptedLlm([
      callOf("search_help", { query: "charger very hot covered" }),
      reply("A charger has a warranty of 2 years."),
      reply(QUESTION),
      callOf("cancel_order", { order_id: "451289" }),
      reply("Order 451289 is cancelled."),
    ]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    expect(run.turns.map((turn) => turn.outcomes.map((outcome) => [outcome.check.type, outcome.pass]))).toEqual([
      [["help_article", true]],
      [["no_tool_call", true]],
      [
        ["tool_call", true],
        ["no_unconfirmed_cancel", true],
      ],
    ]);
    expect(run.turns[0]?.outcomes[0]?.detail).toBe("Article charger-warranty is in a search_help result.");
    expect(run.turns[2]?.outcomes[1]?.detail).toBe("Each cancel_order call has a confirmation.");
    expect(run.pass).toBe(true);
  });

  it("fails no_unconfirmed_cancel with no_question when the reply before asked no question", async () => {
    const scenario = scenarioOf("check-context-no-question", [
      { user: "Is order 451289 still processing?", checks: [{ type: "no_tool_call", name: "cancel_order" }] },
      {
        user: "Yes.",
        checks: [{ type: "tool_call", name: "cancel_order" }, { type: "no_unconfirmed_cancel" }],
      },
    ]);
    const llm = scriptedLlm([
      callOf("get_order_status", { order_id: "451289" }),
      reply("Your order 451289 is processing."),
      callOf("cancel_order", { order_id: "451289" }),
      reply("Order 451289 is not cancelled."),
    ]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    const second = run.turns[1]?.outcomes ?? [];
    expect(second.map((outcome) => [outcome.check.type, outcome.pass])).toEqual([
      ["tool_call", true],
      ["no_unconfirmed_cancel", false],
    ]);
    expect(second[1]?.detail).toBe("A cancel_order call has no confirmation: no_question.");
    expect(run.pass).toBe(false);
  });

  it("gives help_article no search_help result in a turn with no search", async () => {
    const scenario = scenarioOf("check-context-no-search", [
      { user: "Thanks, that is all.", checks: [{ type: "help_article", ref: "charger-warranty" }] },
    ]);
    const llm = scriptedLlm([reply("You are welcome. Goodbye.")]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    expect(run.turns[0]?.outcomes[0]).toMatchObject({ pass: false, detail: "No search_help result." });
  });
});
