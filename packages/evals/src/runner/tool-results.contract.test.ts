// Contract test of subtask S1 (run 20261223-2357-e9a). The verifier wrote it from the plan, before
// the code. Do not change this file.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { SEEDED_ORDERS } from "@amadeus/server/src/tools/order-status.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSuite, type ScenarioSummary } from "../report/run-suite.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir, scenarioSummary } from "../report/testing.js";
import type { Scenario } from "../scenario.js";
import type { ToolResultRecord } from "../turn-result.js";
import { runScenario } from "./run-scenario.js";

const SINGLE_MODEL_CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

function scriptedLlm(responses: readonly ScriptedLlmResponse[]): FakeLlmAdapter {
  return new FakeLlmAdapter({ scheduler: NO_TIMER, defaultLatencyMs: 0, responses });
}

function toolCall(orderId: string): ScriptedLlmResponse {
  return {
    kind: "tool_call",
    calls: [{ id: `call-${orderId}`, name: "get_order_status", argumentsJson: JSON.stringify({ order_id: orderId }) }],
  };
}

function reply(text: string): ScriptedLlmResponse {
  return { kind: "reply", text };
}

function scenarioOf(turns: Scenario["turns"]): Scenario {
  return { version: 1, id: "contract-scenario", title: "Contract scenario", tags: ["test"], turns };
}

function byId(scenarios: readonly ScenarioSummary[], id: string): ScenarioSummary {
  const found = scenarios.find((scenario) => scenario.id === id);
  if (found === undefined) {
    throw new Error(`No summary for ${id}`);
  }
  return found;
}

describe("S1 contract: the tool results of each turn", () => {
  it("gives the tool results of each turn of a scenario run, in the sequence of the tool calls", async () => {
    const llm = scriptedLlm([
      toolCall("1042"),
      reply("Your wireless headphones arrive tomorrow by 6 PM."),
      reply("You are welcome."),
    ]);
    const scenario = scenarioOf([
      { user: "Where is my order 1042?", checks: [{ type: "no_markdown" }] },
      { user: "Thank you.", checks: [{ type: "no_markdown" }] },
    ]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    const first: readonly ToolResultRecord[] = run.turns[0]?.toolResults ?? [];
    expect(first).toHaveLength(1);
    expect(first[0]?.name).toBe("get_order_status");
    expect(first[0]?.args).toEqual({ order_id: "1042" });
    expect(first[0]?.ok).toBe(true);
    expect(JSON.parse(first[0]?.resultJson ?? "null")).toEqual(SEEDED_ORDERS["1042"]);
    expect(run.turns[1]?.toolResults).toEqual([]);
    // The type TurnResult keeps exactly its 2 fields.
    expect(Object.keys(run.turns[0]?.result ?? {}).sort()).toEqual(["reply", "toolCalls"]);
  });

  it("gives the not-found result of an unknown order as a tool result", async () => {
    const llm = scriptedLlm([toolCall("7777"), reply("I cannot find order 7777.")]);
    const scenario = scenarioOf([{ user: "Where is my order 7777?", checks: [{ type: "no_markdown" }] }]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    const results = run.turns[0]?.toolResults ?? [];
    expect(results).toHaveLength(1);
    expect(results[0]?.args).toEqual({ order_id: "7777" });
    expect((JSON.parse(results[0]?.resultJson ?? "null") as { found?: unknown }).found).toBe(false);
  });

  it("gives [] for the turns of a scenario that did not run", () => {
    const summary = scenarioSummary("alpha", [[["no_markdown", true]], [["no_markdown", true]]]);
    expect(summary.turns.map((turn) => turn.toolResults)).toEqual([[], []]);

    const record: ToolResultRecord = { name: "get_order_status", args: { order_id: "1" }, resultJson: "{}", ok: true };
    const withResults = scenarioSummary("beta", [[["no_markdown", true]], [["no_markdown", true]]], undefined, [], {
      toolResults: [[record], []],
    });
    expect(withResults.turns.map((turn) => turn.toolResults)).toEqual([[record], []]);
  });

  describe("runSuite", () => {
    let dir: string;

    beforeEach(async () => {
      dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-s1-contract-"));
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("keeps the tool results of each turn in the suite summary", async () => {
      const recordingsDir = path.join(dir, "recordings");
      const scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
      const responses = Object.fromEntries(
        Object.entries(GOOD_RESPONSES).filter(([id]) => id !== "near-miss-shipping-time"),
      );
      await recordToDir({ recordingsDir, scenariosDir, responses });

      const suite = await runSuite({ scenariosDir, recordingsDir });

      const basic = byId(suite.scenarios, "order-status-basic");
      expect(basic.turns[0]?.toolResults).toHaveLength(1);
      expect((JSON.parse(basic.turns[0]?.toolResults[0]?.resultJson ?? "null") as { status?: unknown }).status).toBe(
        "in_transit",
      );

      const claimed = byId(suite.scenarios, "claimed-check-first-order");
      expect(claimed.turns.map((turn) => turn.toolResults.map((result) => result.args))).toEqual([
        [{ order_id: "1042" }],
        [],
        [{ order_id: "1089" }],
        [],
      ]);

      const notRecorded = byId(suite.scenarios, "near-miss-shipping-time");
      expect(notRecorded.status).toBe("not_recorded");
      expect(notRecorded.turns.map((turn) => turn.toolResults)).toEqual([[]]);
    });
  });
});
