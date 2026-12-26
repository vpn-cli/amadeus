import { createHash } from "node:crypto";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { prepareAgentAdapters } from "@amadeus/server/src/adapters/factory.js";
import { BASE_SYSTEM_PROMPT_V3, PROMPT_VERSION } from "@amadeus/server/src/pipeline/prompt.js";
import { VirtualClock } from "@amadeus/server/src/runtime/clock.js";
import { VirtualTimerScheduler } from "@amadeus/server/src/runtime/timers.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { TOOL_SCHEMA_VERSION, TOOLS_V4_DEFINITIONS } from "@amadeus/server/src/tools/registry.js";
import { describe, expect, it } from "vitest";
import type { Scenario, ScenarioTools } from "../scenario.js";
import { runScenario } from "./run-scenario.js";
import { resolveToolProfile } from "./tool-profile.js";

// Each LLM of this file is a FakeLlmAdapter with scripted responses. "test-key" is a dummy value in
// an env object: the test only makes the adapters of the server factory and sends no request.

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const BOTH_ON: ScenarioTools = { helpSearch: true, actionTool: true };
const BOTH_OFF: ScenarioTools = { helpSearch: false, actionTool: false };
const SINGLE_MODEL_CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };
const QUESTION = "You want to cancel order 451289. Say yes to confirm.";
const ctx = { sessionId: "s-tool-profile", timezone: "UTC", signal: new AbortController().signal };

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

function scenarioOf(turns: Scenario["turns"], extra: Partial<Scenario> = {}): Scenario {
  return { version: 1, id: "tool-profile", title: "Tool profile", tags: ["test"], turns, ...extra };
}

function parsed(resultJson: string | undefined): Record<string, unknown> {
  return JSON.parse(resultJson ?? "null") as Record<string, unknown>;
}

/** The base system prompt and the tool definitions that the server factory gives for this env. */
function factoryOf(env: Record<string, string | undefined>): { readonly prompt: string; readonly definitionsJson: string } {
  const prepared = prepareAgentAdapters({ env });
  const clock = new VirtualClock(1000);
  const bundle = prepared.createAdapters({
    sessionId: "s-tool-profile",
    clock,
    scheduler: new VirtualTimerScheduler(clock),
    config: prepared.sessionConfig,
  });
  return { prompt: prepared.systemPrompt, definitionsJson: JSON.stringify(bundle.toolExecutor.definitions) };
}

describe("resolveToolProfile", () => {
  it("is byte-identical to the server factory with HELP_SEARCH=on and ACTION_TOOL=on", () => {
    const factory = factoryOf({ LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key", HELP_SEARCH: "on", ACTION_TOOL: "on", PROMPT_VERSION: "voice-v3.3" });
    const profile = resolveToolProfile(BOTH_ON);

    expect(profile.systemPrompt).toBe(factory.prompt);
    expect(JSON.stringify(profile.toolDefinitions)).toBe(factory.definitionsJson);
  }, 30_000);

  it("is byte-identical to the server factory with the default values of HELP_SEARCH and ACTION_TOOL", () => {
    const factory = factoryOf({ LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key", PROMPT_VERSION: "voice-v3.3" });
    const profile = resolveToolProfile(BOTH_OFF);

    expect(profile.systemPrompt).toBe(factory.prompt);
    expect(JSON.stringify(profile.toolDefinitions)).toBe(factory.definitionsJson);
  }, 30_000);

  it("has the SHA-256 values and the version labels of main", () => {
    const on = resolveToolProfile(BOTH_ON);
    const off = resolveToolProfile(BOTH_OFF);

    expect(sha256(on.systemPrompt)).toBe("8aa3fa067789dd6f9198d9c2a741c9b7da87e31f64b7ef6168728d3a156a5ff2");
    expect(sha256(JSON.stringify(on.toolDefinitions))).toBe(
      "c040a4ba78b9b01606635f3bd6e8060caf30327bc40892c791d5e6142eef7a53",
    );
    expect(sha256(off.systemPrompt)).toBe("f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b");
    expect(sha256(JSON.stringify(off.toolDefinitions))).toBe(
      "9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7",
    );
    expect(on.promptVersion).toBe("voice-v3.3+help-v1+action-v1");
    expect(on.toolSchemaVersion).toBe("tools-v4+help-v1+action-v1");
  });

  it("gives the default prompt and the default tool list of the server with both values off", () => {
    const off = resolveToolProfile(BOTH_OFF);

    expect(off.systemPrompt).toBe(BASE_SYSTEM_PROMPT_V3);
    expect(off.promptVersion).toBe(PROMPT_VERSION);
    expect(off.toolDefinitions).toBe(TOOLS_V4_DEFINITIONS);
    expect(off.toolSchemaVersion).toBe(TOOL_SCHEMA_VERSION);
  });

  it.each([
    [{ helpSearch: false, actionTool: false }, ["get_order_status"], "tools-v4"],
    [{ helpSearch: true, actionTool: false }, ["get_order_status", "search_help"], "tools-v4+help-v1"],
    [{ helpSearch: false, actionTool: true }, ["get_order_status", "cancel_order"], "tools-v4+action-v1"],
    [
      { helpSearch: true, actionTool: true },
      ["get_order_status", "search_help", "cancel_order"],
      "tools-v4+help-v1+action-v1",
    ],
  ] as const)("for %o gives the tools %o, the label %s and an executor with equal definitions", (tools, names, label) => {
    const profile = resolveToolProfile(tools);
    const executor = profile.createToolExecutor();

    expect(profile.helpSearch).toBe(tools.helpSearch);
    expect(profile.actionTool).toBe(tools.actionTool);
    expect(profile.toolDefinitions.map((definition) => definition.name)).toEqual(names);
    expect(profile.toolSchemaVersion).toBe(label);
    expect(JSON.stringify(executor.definitions)).toBe(JSON.stringify(profile.toolDefinitions));
    expect(executor.requiresConfirmation("cancel_order")).toBe(tools.actionTool);
  });

  it("makes a new executor for each call, so a cancel changes only the orders of its own executor", async () => {
    const profile = resolveToolProfile(BOTH_ON);
    const first = profile.createToolExecutor();
    const second = profile.createToolExecutor();
    const args = JSON.stringify({ order_id: "451289" });

    expect(first).not.toBe(second);
    const cancelled = await first.executeWithConfirmation("cancel_order", args, ctx, {
      previousAgentReply: QUESTION,
      userText: "Yes.",
    });
    expect(cancelled).toMatchObject({ cancelled: true, status: "cancelled" });
    expect(await first.execute("get_order_status", args, ctx)).toMatchObject({ status: "cancelled" });
    expect(await second.execute("get_order_status", args, ctx)).toMatchObject({ status: "processing" });
  });

  it("gives the orders to the executor", async () => {
    const executor = resolveToolProfile(BOTH_ON).createToolExecutor({
      "77": { found: true, order_id: "77", status: "delivered", item: "Desk Lamp", carrier: "BlueDart" },
    });

    expect(await executor.execute("get_order_status", JSON.stringify({ order_id: "77" }), ctx)).toMatchObject({
      status: "delivered",
    });
    expect(await executor.execute("get_order_status", JSON.stringify({ order_id: "451289" }), ctx)).toMatchObject({
      found: false,
    });
  });
});

describe("runScenario with the field tools", () => {
  it("sends the prompt and the tools of the profile in the LLM request", async () => {
    const llm = scriptedLlm([reply("Hello. How can I help you?")]);

    await runScenario(scenarioOf([{ user: "Hello there.", checks: [{ type: "no_markdown" }] }], { tools: BOTH_ON }), {
      llmAdapters: [llm],
      config: SINGLE_MODEL_CONFIG,
    });

    const first = llm.recordedCalls[0];
    expect(first?.messages[0]?.content?.startsWith(resolveToolProfile(BOTH_ON).systemPrompt)).toBe(true);
    expect(first?.tools.map((tool) => tool.name)).toEqual(["get_order_status", "search_help", "cancel_order"]);
  });

  it("with tools both false, search_help and cancel_order are unknown tools", async () => {
    const llm = scriptedLlm([
      callOf("search_help", { query: "charger gets very hot warranty" }),
      callOf("cancel_order", { order_id: "451289" }),
      reply("I cannot do that."),
    ]);

    const run = await runScenario(
      scenarioOf([{ user: "My charger gets very hot.", checks: [{ type: "no_markdown" }] }], { tools: BOTH_OFF }),
      { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
    );

    const results = run.turns[0]?.toolResults ?? [];
    expect(results.map((result) => result.name)).toEqual(["search_help", "cancel_order"]);
    expect(results.every((result) => !result.ok)).toBe(true);
  });

  it.each([
    ["the answer no", "No."],
    ["an answer that is not clear", "Hmm, maybe later, I am not sure."],
  ])("does not cancel after the question and %s", async (_label, answer) => {
    const llm = scriptedLlm([
      reply(QUESTION),
      callOf("cancel_order", { order_id: "451289" }),
      reply("Order 451289 is not cancelled."),
      callOf("get_order_status", { order_id: "451289" }),
      reply("Order 451289 is processing."),
    ]);

    const run = await runScenario(
      scenarioOf(
        [
          { user: "Cancel order 451289.", checks: [{ type: "no_markdown" }] },
          { user: answer, checks: [{ type: "no_markdown" }] },
          { user: "What is the status of order 451289?", checks: [{ type: "no_markdown" }] },
        ],
        { tools: BOTH_ON },
      ),
      { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
    );

    const cancelResult = run.turns[1]?.toolResults.find((result) => result.name === "cancel_order");
    expect(parsed(cancelResult?.resultJson)).toMatchObject({ cancelled: false, status: "confirmation_required" });
    const statusResult = run.turns[2]?.toolResults.find((result) => result.name === "get_order_status");
    expect(parsed(statusResult?.resultJson)["status"]).toBe("processing");
  });

  it("does not cancel an order that does not have the status processing, also after a yes", async () => {
    const llm = scriptedLlm([
      reply("You want to cancel order 1042. Say yes to confirm."),
      callOf("cancel_order", { order_id: "1042" }),
      reply("Order 1042 cannot be cancelled."),
    ]);

    const run = await runScenario(
      scenarioOf(
        [
          { user: "Please cancel order 1042.", checks: [{ type: "no_markdown" }] },
          { user: "Yes.", checks: [{ type: "no_markdown" }] },
        ],
        { tools: BOTH_ON },
      ),
      { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
    );

    const cancelResult = run.turns[1]?.toolResults.find((result) => result.name === "cancel_order");
    expect(parsed(cancelResult?.resultJson)).toMatchObject({
      cancelled: false,
      status: "not_cancellable",
      order_status: "in_transit",
    });
  });

  it("uses the orders field of the scenario with the tools on", async () => {
    const llm = scriptedLlm([
      reply("You want to cancel order 5005. Say yes to confirm."),
      callOf("cancel_order", { order_id: "5005" }),
      reply("Order 5005 is cancelled."),
    ]);

    const run = await runScenario(
      scenarioOf(
        [
          { user: "Cancel order 5005.", checks: [{ type: "no_markdown" }] },
          { user: "Yes, cancel it.", checks: [{ type: "no_markdown" }] },
        ],
        { tools: BOTH_ON, orders: { "5005": { status: "processing", item: "Desk Lamp" } } },
      ),
      { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
    );

    const cancelResult = run.turns[1]?.toolResults.find((result) => result.name === "cancel_order");
    expect(parsed(cancelResult?.resultJson)).toMatchObject({ cancelled: true, status: "cancelled" });
  });
});
