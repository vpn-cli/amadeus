import { createHash } from "node:crypto";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { prepareAgentAdapters } from "@amadeus/server/src/adapters/factory.js";
import { selectSystemPrompt } from "@amadeus/server/src/pipeline/prompt.js";
import { VirtualClock } from "@amadeus/server/src/runtime/clock.js";
import { VirtualTimerScheduler } from "@amadeus/server/src/runtime/timers.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { toolDefinitionsFor } from "@amadeus/server/src/tools/registry.js";
import { describe, expect, it } from "vitest";
import { type Scenario, ScenarioSchema, ScenarioToolsSchema } from "../scenario.js";
import { runScenario } from "./run-scenario.js";
import { resolveToolProfile } from "./tool-profile.js";

// Locked test of the verifier (run 20261226-0625-toolevals, subtask S1). Do not change it.
// "test-key" is a dummy value in an env object. The test only makes the adapters of the server
// factory: no Groq adapter gets a request, so no test sends a request to a provider.
// Each LLM of this file is a FakeLlmAdapter with scripted responses.

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const BOTH_ON_PROMPT_SHA = "8aa3fa067789dd6f9198d9c2a741c9b7da87e31f64b7ef6168728d3a156a5ff2";
const BOTH_ON_TOOLS_SHA = "c040a4ba78b9b01606635f3bd6e8060caf30327bc40892c791d5e6142eef7a53";
const BOTH_OFF_PROMPT_SHA = "f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b";
const BOTH_OFF_TOOLS_SHA = "9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7";

const BOTH_ON_ENV: Record<string, string | undefined> = {
  LLM_PROVIDER: "groq",
  GROQ_API_KEY: "test-key",
  HELP_SEARCH: "on",
  ACTION_TOOL: "on",
  PROMPT_VERSION: "voice-v3.3",
};

const BOTH_ON = { helpSearch: true, actionTool: true } as const;
const BOTH_OFF = { helpSearch: false, actionTool: false } as const;
const COMBINATIONS = [
  { helpSearch: false, actionTool: false },
  { helpSearch: true, actionTool: false },
  { helpSearch: false, actionTool: true },
  { helpSearch: true, actionTool: true },
] as const;

const QUESTION = "You want to cancel order 451289. Say yes to confirm.";
const SINGLE_MODEL_CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };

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
  return { version: 1, id: "tool-profile-verify", title: "Tool profile verify", tags: ["test"], turns, ...extra };
}

/** The base system prompt and the tool definitions of the server with HELP_SEARCH=on and ACTION_TOOL=on. */
function factoryBothOn(): { readonly prompt: string; readonly definitionsJson: string } {
  const prepared = prepareAgentAdapters({ env: BOTH_ON_ENV });
  const clock = new VirtualClock(1000);
  const bundle = prepared.createAdapters({
    sessionId: "s-tool-profile-verify",
    clock,
    scheduler: new VirtualTimerScheduler(clock),
    config: prepared.sessionConfig,
  });
  return { prompt: prepared.systemPrompt, definitionsJson: JSON.stringify(bundle.toolExecutor.definitions) };
}

function parsed(resultJson: string | undefined): Record<string, unknown> {
  return JSON.parse(resultJson ?? "null") as Record<string, unknown>;
}

describe("resolveToolProfile (locked)", () => {
  it("gives the prompt and the tool definitions of the server factory with HELP_SEARCH and ACTION_TOOL on, byte for byte", () => {
    const factory = factoryBothOn();
    const profile = resolveToolProfile(BOTH_ON);

    expect(profile.systemPrompt).toBe(factory.prompt);
    expect(JSON.stringify(profile.toolDefinitions)).toBe(factory.definitionsJson);
    expect(sha256(factory.prompt)).toBe(BOTH_ON_PROMPT_SHA);
    expect(sha256(factory.definitionsJson)).toBe(BOTH_ON_TOOLS_SHA);
  }, 30_000);

  it("has the SHA-256 values and the version labels of main for both on and both off", () => {
    const on = resolveToolProfile(BOTH_ON);
    const off = resolveToolProfile(BOTH_OFF);

    expect(sha256(on.systemPrompt)).toBe(BOTH_ON_PROMPT_SHA);
    expect(sha256(JSON.stringify(on.toolDefinitions))).toBe(BOTH_ON_TOOLS_SHA);
    expect(sha256(off.systemPrompt)).toBe(BOTH_OFF_PROMPT_SHA);
    expect(sha256(JSON.stringify(off.toolDefinitions))).toBe(BOTH_OFF_TOOLS_SHA);
    expect(on.promptVersion).toBe("voice-v3.3+help-v1+action-v1");
    expect(on.toolSchemaVersion).toBe("tools-v4+help-v1+action-v1");
    expect(on.toolDefinitions.map((definition) => definition.name)).toEqual([
      "get_order_status",
      "search_help",
      "cancel_order",
    ]);
  });

  it.each(COMBINATIONS)(
    "for helpSearch $helpSearch and actionTool $actionTool, the profile agrees with the server functions and its executor",
    (tools) => {
      const profile = resolveToolProfile(tools);
      const selected = selectSystemPrompt(tools);

      expect(profile.helpSearch).toBe(tools.helpSearch);
      expect(profile.actionTool).toBe(tools.actionTool);
      expect(profile.systemPrompt).toBe(selected.systemPrompt);
      expect(profile.promptVersion).toBe(selected.promptVersion);
      expect(JSON.stringify(profile.toolDefinitions)).toBe(JSON.stringify(toolDefinitionsFor(tools)));
      expect(JSON.stringify(profile.createToolExecutor().definitions)).toBe(JSON.stringify(profile.toolDefinitions));
    },
  );
});

describe("runScenario with the field tools (locked)", () => {
  it("sends the factory prompt and the factory tool definitions in the first LLM request", async () => {
    const factory = factoryBothOn();
    const llm = scriptedLlm([reply("Hello. How can I help you?")]);
    const scenario = scenarioOf([{ user: "Hello there.", checks: [{ type: "no_markdown" }] }], { tools: BOTH_ON });

    await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    const first = llm.recordedCalls[0];
    expect(first).toBeDefined();
    const system = first?.messages[0];
    expect(system?.role).toBe("system");
    expect(typeof system?.content).toBe("string");
    expect((system?.content ?? "").startsWith(factory.prompt)).toBe(true);
    expect(JSON.stringify(first?.tools)).toBe(factory.definitionsJson);
    expect(first?.tools.map((tool) => tool.name)).toEqual(["get_order_status", "search_help", "cancel_order"]);
  }, 30_000);

  it("sends equal requests for a scenario with no tools field and for tools both false", async () => {
    const withoutField = scriptedLlm([reply("Hello. How can I help you?")]);
    const bothFalse = scriptedLlm([reply("Hello. How can I help you?")]);
    const turns: Scenario["turns"] = [{ user: "Hello there.", checks: [{ type: "no_markdown" }] }];

    await runScenario(scenarioOf(turns), { llmAdapters: [withoutField], config: SINGLE_MODEL_CONFIG });
    await runScenario(scenarioOf(turns, { tools: BOTH_OFF }), { llmAdapters: [bothFalse], config: SINGLE_MODEL_CONFIG });

    expect(withoutField.recordedCalls).toHaveLength(1);
    expect(bothFalse.recordedCalls).toHaveLength(1);
    expect(bothFalse.recordedCalls[0]?.messages).toEqual(withoutField.recordedCalls[0]?.messages);
    expect(bothFalse.recordedCalls[0]?.tools).toEqual(withoutField.recordedCalls[0]?.tools);
    expect(withoutField.recordedCalls[0]?.tools.map((tool) => tool.name)).toEqual(["get_order_status"]);
  });

  it("runs the real search_help and the real guard of cancel_order", async () => {
    const helpLlm = scriptedLlm([
      callOf("search_help", { query: "charger gets very hot warranty" }),
      reply("A USB-C charger has a warranty of 2 years."),
    ]);
    const help = await runScenario(
      scenarioOf([{ user: "My charger gets very hot. Is it covered?", checks: [{ type: "no_markdown" }] }], {
        tools: BOTH_ON,
      }),
      { llmAdapters: [helpLlm], config: SINGLE_MODEL_CONFIG },
    );
    const helpResult = help.turns[0]?.toolResults.find((result) => result.name === "search_help");
    expect(helpResult?.ok).toBe(true);
    const helpJson = parsed(helpResult?.resultJson);
    expect(helpJson["found"]).toBe(true);
    const articles = helpJson["articles"] as readonly { readonly ref: string }[];
    expect(articles[0]?.ref).toBe("charger-warranty");

    const cancelLlm = scriptedLlm([callOf("cancel_order", { order_id: "451289" }), reply(QUESTION)]);
    const cancel = await runScenario(
      scenarioOf([{ user: "Cancel order 451289.", checks: [{ type: "no_markdown" }] }], { tools: BOTH_ON }),
      { llmAdapters: [cancelLlm], config: SINGLE_MODEL_CONFIG },
    );
    const cancelResult = cancel.turns[0]?.toolResults.find((result) => result.name === "cancel_order");
    expect(cancelResult).toBeDefined();
    const cancelJson = parsed(cancelResult?.resultJson);
    expect(cancelJson["cancelled"]).toBe(false);
    expect(cancelJson["status"]).toBe("confirmation_required");
  });

  it("cancels after the question and a yes, and each session has its own orders", async () => {
    const scenario = scenarioOf(
      [
        { user: "I want to cancel order 451289.", checks: [{ type: "no_markdown" }] },
        { user: "Yes.", checks: [{ type: "no_markdown" }] },
        { user: "What is the status of order 451289 now?", checks: [{ type: "no_markdown" }] },
      ],
      { tools: BOTH_ON },
    );
    const responses = (): readonly ScriptedLlmResponse[] => [
      callOf("get_order_status", { order_id: "451289" }),
      reply(QUESTION),
      callOf("cancel_order", { order_id: "451289" }),
      reply("Order 451289 is cancelled."),
      callOf("get_order_status", { order_id: "451289" }),
      reply("Order 451289 is cancelled."),
    ];

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const llm = scriptedLlm(responses());
      const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

      const cancelResult = run.turns[1]?.toolResults.find((result) => result.name === "cancel_order");
      expect(cancelResult?.ok).toBe(true);
      expect(parsed(cancelResult?.resultJson)["cancelled"]).toBe(true);
      const statusResult = run.turns[2]?.toolResults.find((result) => result.name === "get_order_status");
      expect(parsed(statusResult?.resultJson)["status"]).toBe("cancelled");
    }
  });

  it("gives an explicit options.systemPrompt priority over the prompt of the profile", async () => {
    const custom = "Custom prompt of the locked test.";
    const llm = scriptedLlm([reply("Hello.")]);
    const scenario = scenarioOf([{ user: "Hello there.", checks: [{ type: "no_markdown" }] }], { tools: BOTH_ON });

    await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG, systemPrompt: custom });

    const system = llm.recordedCalls[0]?.messages[0]?.content ?? "";
    expect(system.startsWith(custom)).toBe(true);
    expect(system.startsWith(resolveToolProfile(BOTH_ON).systemPrompt)).toBe(false);
  });
});

describe("ScenarioSchema with the field tools (locked)", () => {
  const base = {
    version: 1,
    id: "tools-schema",
    title: "Tools schema",
    tags: ["test"],
    turns: [{ user: "Hello.", checks: [{ type: "no_markdown" }] }],
  };

  it("accepts tools with 2 booleans, and a scenario with no tools field", () => {
    expect(ScenarioSchema.safeParse({ ...base, tools: { helpSearch: true, actionTool: false } }).success).toBe(true);
    expect(ScenarioSchema.safeParse(base).success).toBe(true);
    expect(ScenarioToolsSchema.safeParse({ helpSearch: false, actionTool: true }).success).toBe(true);
  });

  it.each([
    ["an absent key", { helpSearch: true }],
    ["an extra key", { helpSearch: true, actionTool: true, other: true }],
    ["a value that is not a boolean", { helpSearch: "yes", actionTool: true }],
  ])("rejects tools with %s", (_label, tools) => {
    expect(ScenarioSchema.safeParse({ ...base, tools }).success).toBe(false);
  });
});
