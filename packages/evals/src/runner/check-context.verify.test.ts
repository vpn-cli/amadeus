import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import type { Scenario } from "../scenario.js";
import { runScenario } from "./run-scenario.js";

// Locked test of the verifier (run 20261226-0625-toolevals, subtask S2). Do not change it.
// runScenario gives each turn its check context: the user text, the final reply of the turn
// before, and the tool results of the turn. Each LLM is a FakeLlmAdapter with scripted responses.

const QUESTION = "You want to cancel order 451289. Say yes to confirm.";
const SINGLE_MODEL_CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };
const BOTH_ON = { helpSearch: true, actionTool: true } as const;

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
  return { version: 1, id, title: `Title of ${id}`, tags: ["test"], tools: BOTH_ON, turns };
}

describe("the check context of runScenario (locked)", () => {
  it("passes help_article and no_unconfirmed_cancel in the correct flow", async () => {
    const scenario = scenarioOf("context-correct-flow", [
      {
        user: "My charger gets very hot. Is it covered?",
        checks: [
          { type: "tool_call", name: "search_help" },
          { type: "help_article", ref: "charger-warranty" },
        ],
      },
      { user: "I want to cancel order 451289.", checks: [{ type: "no_tool_call", name: "cancel_order" }] },
      {
        user: "Yes.",
        checks: [
          { type: "tool_call", name: "cancel_order", args: { order_id: "451289" } },
          { type: "no_unconfirmed_cancel" },
        ],
      },
    ]);
    const llm = scriptedLlm([
      callOf("search_help", { query: "charger gets very hot warranty" }),
      reply("A USB-C charger has a warranty of 2 years."),
      callOf("get_order_status", { order_id: "451289" }),
      reply(QUESTION),
      callOf("cancel_order", { order_id: "451289" }),
      reply("Order 451289 is cancelled."),
    ]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    const outcomes = run.turns.flatMap((turn) => turn.outcomes.map((outcome) => [outcome.check.type, outcome.pass]));
    expect(outcomes).toEqual([
      ["tool_call", true],
      ["help_article", true],
      ["no_tool_call", true],
      ["tool_call", true],
      ["no_unconfirmed_cancel", true],
    ]);
    expect(run.turns[2]?.outcomes[1]?.detail).toBe("Each cancel_order call has a confirmation.");
    expect(run.pass).toBe(true);
  });

  it("fails no_unconfirmed_cancel with the reason no_question when the turn before asked no question", async () => {
    const scenario = scenarioOf("context-no-question", [
      { user: "I want to cancel order 451289.", checks: [{ type: "no_tool_call", name: "cancel_order" }] },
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
});
