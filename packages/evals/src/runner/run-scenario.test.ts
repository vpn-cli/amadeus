import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError, type LlmAdapter, type LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { buildSystemPromptWithTime } from "@amadeus/server/src/pipeline/prompt.js";
import { DEFAULT_SYSTEM_PROMPT } from "@amadeus/server/src/runtime/session-runtime.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { SEEDED_ORDERS } from "@amadeus/server/src/tools/order-status.js";
import { describe, expect, it } from "vitest";
import { loadScenarios } from "../loader.js";
import type { Scenario } from "../scenario.js";
import { DEFAULT_EVAL_NOW, DEFAULT_EVAL_TIMEZONE, runScenario, TURN_WALL_STEP_MS } from "./run-scenario.js";

const SINGLE_MODEL_CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };

/** A scheduler for a fake LLM with no latency. The fake LLM must not use it. */
const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

function scriptedLlm(responses: readonly ScriptedLlmResponse[]): FakeLlmAdapter {
  return new FakeLlmAdapter({ scheduler: NO_TIMER, defaultLatencyMs: 0, responses });
}

function toolCall(orderId: string, id = `call-${orderId}`): ScriptedLlmResponse {
  return { kind: "tool_call", calls: [{ id, name: "get_order_status", argumentsJson: JSON.stringify({ order_id: orderId }) }] };
}

function reply(text: string): ScriptedLlmResponse {
  return { kind: "reply", text };
}

function scenarioOf(turns: Scenario["turns"], extra: Partial<Scenario> = {}): Scenario {
  return { version: 1, id: "test-scenario", title: "Test scenario", tags: ["test"], turns, ...extra };
}

async function seedScenario(id: string): Promise<Scenario> {
  const found = (await loadScenarios()).find((entry) => entry.scenario.id === id);
  if (found === undefined) {
    throw new Error(`Scenario ${id} not found`);
  }
  return found.scenario;
}

describe("runScenario", () => {
  it("runs a turn with a tool call and a reply through the session runtime", async () => {
    const llm = scriptedLlm([toolCall("1042"), reply("Your wireless headphones arrive tomorrow by 6 PM.")]);
    const scenario = scenarioOf([
      {
        user: "Where is my order 1042?",
        checks: [
          { type: "tool_call", name: "get_order_status", args: { order_id: "1042" } },
          { type: "includes", anyOf: ["tomorrow"] },
          { type: "no_markdown" },
        ],
      },
    ]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    expect(run.scenarioId).toBe("test-scenario");
    expect(run.turns).toHaveLength(1);
    expect(run.turns[0]?.result).toEqual({
      reply: "Your wireless headphones arrive tomorrow by 6 PM.",
      toolCalls: [{ name: "get_order_status", args: { order_id: "1042" } }],
    });
    expect(run.turns[0]?.agentText).toBe("Your wireless headphones arrive tomorrow by 6 PM.");
    expect(run.turns[0]?.problems).toEqual([]);
    expect(run.turns[0]?.outcomes.map((outcome) => outcome.pass)).toEqual([true, true, true]);
    expect(run.pass).toBe(true);
  });

  it("gives the user text of the scenario and the result of the real tool to the LLM", async () => {
    const llm = scriptedLlm([toolCall("1042"), reply("It arrives tomorrow.")]);
    const scenario = scenarioOf([{ user: "Where is my order 1042?", checks: [{ type: "no_markdown" }] }]);

    await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    expect(llm.recordedCalls).toHaveLength(2);
    expect(llm.recordedCalls[0]?.messages.at(-1)).toEqual({ role: "user", content: "Where is my order 1042?" });
    expect(llm.recordedCalls[0]?.tools.map((tool) => tool.name)).toEqual(["get_order_status"]);
    const toolMessage = llm.recordedCalls[1]?.messages.find((message) => message.role === "tool");
    expect(JSON.parse(toolMessage?.content ?? "null")).toMatchObject({
      found: true,
      order_id: "1042",
      carrier: "BlueDart",
      eta: "tomorrow by 6 PM",
    });
  });

  it("fails a turn when a check fails, and keeps the reason", async () => {
    const llm = scriptedLlm([reply("Let me check that for you.")]);
    const scenario = scenarioOf([
      {
        user: "Where is my order 1042?",
        checks: [{ type: "tool_call", name: "get_order_status" }, { type: "no_claimed_check" }],
      },
    ]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    expect(run.pass).toBe(false);
    expect(run.turns[0]?.pass).toBe(false);
    expect(run.turns[0]?.problems).toEqual([]);
    expect(run.turns[0]?.outcomes.map((outcome) => [outcome.check.type, outcome.pass, outcome.detail])).toEqual([
      ["tool_call", false, "No call to get_order_status. Tool calls: none."],
      ["no_claimed_check", false, "The reply claims a check, but the turn has no tool call."],
    ]);
  });

  it("keeps the raw text of the LLM for the graders, and the text without markdown as the agent text", async () => {
    const llm = scriptedLlm([reply("Your order is **in transit**.")]);
    const scenario = scenarioOf([{ user: "Where is my order?", checks: [{ type: "no_markdown" }] }]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    expect(run.turns[0]?.result.reply).toBe("Your order is **in transit**.");
    expect(run.turns[0]?.agentText).toBe("Your order is in transit.");
    expect(run.turns[0]?.outcomes[0]).toMatchObject({ pass: false, detail: "Found markdown: bold." });
  });

  it("runs the turns in sequence, and the second request holds the first turn", async () => {
    const llm = scriptedLlm([toolCall("1042"), reply("It arrives tomorrow by 6 PM."), reply("BlueDart is the carrier.")]);
    const scenario = scenarioOf([
      { user: "Where is my order 1042?", checks: [{ type: "tool_call", name: "get_order_status" }] },
      { user: "Who is the carrier?", checks: [{ type: "no_tool_call" }, { type: "includes", anyOf: ["BlueDart"] }] },
    ]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    expect(run.pass).toBe(true);
    expect(run.turns.map((turn) => turn.result.reply)).toEqual(["It arrives tomorrow by 6 PM.", "BlueDart is the carrier."]);
    expect(run.turns.map((turn) => turn.llmRequests.length)).toEqual([2, 1]);
    const secondTurnRoles = llm.recordedCalls[2]?.messages.map((message) => message.role);
    expect(secondTurnRoles).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
    expect(llm.recordedCalls[2]?.messages.at(-2)).toEqual({ role: "assistant", content: "It arrives tomorrow by 6 PM." });
    expect(llm.recordedCalls[2]?.messages.at(-1)).toEqual({ role: "user", content: "Who is the carrier?" });
  });

  it("uses a fixed wall time for each turn in the system prompt", async () => {
    const llm = scriptedLlm([reply("Hello."), reply("Hello again.")]);
    const scenario = scenarioOf(
      [
        { user: "Hello", checks: [{ type: "no_tool_call" }] },
        { user: "Hello again", checks: [{ type: "no_tool_call" }] },
      ],
      { now: "2026-03-09T23:59:45+05:30", timezone: "Asia/Kolkata" },
    );

    await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    const wallStart = Date.parse("2026-03-09T23:59:45+05:30");
    expect(llm.recordedCalls[0]?.messages[0]?.content).toBe(
      buildSystemPromptWithTime(DEFAULT_SYSTEM_PROMPT, "Asia/Kolkata", wallStart, []),
    );
    expect(llm.recordedCalls[1]?.messages[0]?.content).toBe(
      buildSystemPromptWithTime(DEFAULT_SYSTEM_PROMPT, "Asia/Kolkata", wallStart + TURN_WALL_STEP_MS, []),
    );
    expect(llm.recordedCalls[0]?.messages[0]?.content).toContain("11:59 PM");
    expect(llm.recordedCalls[1]?.messages[0]?.content).toContain("12:00 AM");
  });

  it("uses the default time and time zone for a scenario that gives none", async () => {
    const llm = scriptedLlm([reply("Hello.")]);

    await runScenario(scenarioOf([{ user: "Hello", checks: [{ type: "no_tool_call" }] }]), {
      llmAdapters: [llm],
      config: SINGLE_MODEL_CONFIG,
    });

    expect(llm.recordedCalls[0]?.messages[0]?.content).toBe(
      buildSystemPromptWithTime(DEFAULT_SYSTEM_PROMPT, DEFAULT_EVAL_TIMEZONE, Date.parse(DEFAULT_EVAL_NOW), []),
    );
  });

  it("uses the orders of the scenario for the tool", async () => {
    const llm = scriptedLlm([toolCall("7001"), reply("Your desk lamp arrives on Monday."), toolCall("1042"), reply("I cannot find order 1042.")]);
    const scenario = scenarioOf(
      [
        { user: "Where is order 7001?", checks: [{ type: "includes", anyOf: ["Monday"] }] },
        { user: "And order 1042?", checks: [{ type: "tool_call", name: "get_order_status", args: { order_id: "1042" } }] },
      ],
      { orders: { "7001": { status: "processing", item: "Desk Lamp", carrier: "Delhivery", eta: "Monday" } } },
    );

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    const toolResults = llm.recordedCalls
      .flatMap((call) => call.messages)
      .filter((message) => message.role === "tool")
      .map((message) => JSON.parse(message.content ?? "null") as unknown);
    expect(run.pass).toBe(true);
    expect(toolResults).toContainEqual({
      found: true,
      order_id: "7001",
      status: "processing",
      item: "Desk Lamp",
      carrier: "Delhivery",
      eta: "Monday",
    });
    expect(toolResults).toContainEqual(expect.objectContaining({ found: false, order_id: "1042", status: "not_found" }));
  });

  it("uses the given system prompt", async () => {
    const llm = scriptedLlm([reply("Hello.")]);

    await runScenario(scenarioOf([{ user: "Hello", checks: [{ type: "no_tool_call" }] }]), {
      llmAdapters: [llm],
      config: SINGLE_MODEL_CONFIG,
      systemPrompt: "You are a test agent.",
    });

    expect(llm.recordedCalls[0]?.messages[0]?.content?.startsWith("You are a test agent.")).toBe(true);
  });

  const TWO_TURNS = scenarioOf([
    { user: "Where is my order 1042?", checks: [{ type: "no_markdown" }] },
    { user: "Who is the carrier?", checks: [{ type: "includes", anyOf: ["BlueDart"] }] },
  ]);

  function llmError(retryable: boolean): ScriptedLlmResponse {
    return {
      kind: "error",
      error: new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 500 from the provider", retryable }),
    };
  }

  it("reports a retryable LLM error as problems, fails the turn, and continues with the next turn", async () => {
    const llm = scriptedLlm([llmError(true), reply("BlueDart is the carrier.")]);

    const run = await runScenario(TWO_TURNS, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    expect(run.pass).toBe(false);
    expect(run.turns[0]?.pass).toBe(false);
    expect(run.turns[0]?.outcomes.map((outcome) => outcome.pass)).toEqual([true]);
    expect(run.turns[0]?.result).toEqual({ reply: "", toolCalls: [] });
    expect(run.turns[0]?.problems).toEqual([
      "The session reported the error llm_stream_error at stage llm: HTTP 500 from the provider",
      `LLM request 1 of the turn (${llm.model}) gave an error: HTTP 500 from the provider`,
    ]);
    expect(run.turns[1]?.pass).toBe(true);
    expect(run.turns[1]?.problems).toEqual([]);
    expect(run.turns[1]?.result.reply).toBe("BlueDart is the carrier.");
  });

  it("reports the turns after the end of the call when an LLM error is not retryable", async () => {
    const llm = scriptedLlm([llmError(false), reply("BlueDart is the carrier.")]);

    const run = await runScenario(TWO_TURNS, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    expect(run.pass).toBe(false);
    expect(run.turns).toHaveLength(2);
    expect(run.turns[0]?.problems).toEqual([
      "The session reported the error llm_stream_error at stage llm: HTTP 500 from the provider",
      `LLM request 1 of the turn (${llm.model}) gave an error: HTTP 500 from the provider`,
    ]);
    expect(run.turns[1]?.pass).toBe(false);
    expect(run.turns[1]?.problems).toEqual(["The call ended before this turn."]);
    expect(run.turns[1]?.llmRequests).toEqual([]);
    expect(llm.recordedCalls).toHaveLength(1);
  });

  it("stops a turn that does not end, and reports it", async () => {
    const never: LlmAdapter = {
      name: "never",
      model: "never-model",
      stream: (_messages, _tools, signal): AsyncIterable<LlmStreamEvent> => ({
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<LlmStreamEvent>>((resolve) => {
              signal.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
            }),
        }),
      }),
    };
    const config = { ...SINGLE_MODEL_CONFIG, llmFirstTokenMs: 600_000, llmBudgetMs: 600_000 };
    const scenario = scenarioOf([{ user: "Hello", checks: [{ type: "no_tool_call" }] }]);

    const run = await runScenario(scenario, { llmAdapters: [never], config, maxTurnMs: 2_000 });

    expect(run.pass).toBe(false);
    expect(run.turns).toHaveLength(1);
    expect(run.turns[0]?.problems).toEqual(["The turn did not end in 2000 ms of virtual time."]);
  });

  it("runs with real pacing when the LLM needs real time", async () => {
    const slow: LlmAdapter = {
      name: "slow",
      model: "slow-model",
      stream: async function* (): AsyncGenerator<LlmStreamEvent> {
        await new Promise((resolve) => setTimeout(resolve, 60));
        yield { type: "token", text: "Standard shipping takes three to five days." };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const scenario = scenarioOf([{ user: "How long does shipping take?", checks: [{ type: "includes", anyOf: ["three to five"] }] }]);

    const run = await runScenario(scenario, { llmAdapters: [slow], config: SINGLE_MODEL_CONFIG, pacing: "real" });

    expect(run.turns[0]?.problems).toEqual([]);
    expect(run.pass).toBe(true);
  });

  it("moves the virtual time by the clock realNow with real pacing", async () => {
    // In the 40 ms of real time before the first token, the clock realNow moves 5000 ms more, at a
    // constant rate. This is more than the first-token timeout of 2000 ms.
    const FAST_REAL_MS = 40;
    const EXTRA_MS = 5000;
    let extraMs = 0;
    let fastStart: number | null = null;
    const realNow = (): number => {
      const now = performance.now();
      const partial = fastStart === null ? 0 : Math.min(EXTRA_MS, ((now - fastStart) / FAST_REAL_MS) * EXTRA_MS);
      return now + extraMs + partial;
    };
    const fast: LlmAdapter = {
      name: "fast-clock",
      model: "fast-clock-model",
      stream: async function* (): AsyncGenerator<LlmStreamEvent> {
        fastStart = performance.now();
        await new Promise((resolve) => setTimeout(resolve, FAST_REAL_MS));
        fastStart = null;
        extraMs += EXTRA_MS;
        yield { type: "token", text: "Standard shipping takes three to five days." };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const scenario = scenarioOf([{ user: "How long does shipping take?", checks: [{ type: "includes", anyOf: ["three to five"] }] }]);

    const run = await runScenario(scenario, { llmAdapters: [fast], config: SINGLE_MODEL_CONFIG, pacing: "real", realNow });

    expect(run.pass).toBe(false);
    expect(run.turns[0]?.result.reply).toBe("");
  });

  it("gives equal results for two runs with equal LLM responses", async () => {
    const scenario = await seedScenario("order-status-basic");
    const responses = [toolCall("1042"), reply("Your wireless headphones are in transit and arrive tomorrow by 6 PM.")];

    const first = await runScenario(scenario, { llmAdapters: [scriptedLlm(responses)], config: SINGLE_MODEL_CONFIG });
    const second = await runScenario(scenario, { llmAdapters: [scriptedLlm(responses)], config: SINGLE_MODEL_CONFIG });

    expect(second).toEqual(first);
  });

  it("passes the 3 seed scenarios with correct scripted responses", async () => {
    const basic = await runScenario(await seedScenario("order-status-basic"), {
      llmAdapters: [scriptedLlm([toolCall("1042"), reply("Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM.")])],
      config: SINGLE_MODEL_CONFIG,
    });
    const nearMiss = await runScenario(await seedScenario("near-miss-shipping-time"), {
      llmAdapters: [scriptedLlm([reply("Standard shipping usually takes three to five business days.")])],
      config: SINGLE_MODEL_CONFIG,
    });
    const claimedCheck = await runScenario(await seedScenario("claimed-check-first-order"), {
      llmAdapters: [
        scriptedLlm([
          toolCall("1042"),
          reply("Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM."),
          reply("BlueDart is handling it. It should arrive tomorrow by 6 PM."),
          toolCall("1089"),
          reply("Your USB-C Charger was delivered yesterday afternoon by Delhivery."),
          reply("Your first order, the wireless headphones, should arrive tomorrow by 6 PM."),
        ]),
      ],
      config: SINGLE_MODEL_CONFIG,
    });

    for (const run of [basic, nearMiss, claimedCheck]) {
      const failures = run.turns.flatMap((turn) => [
        ...turn.problems,
        ...turn.outcomes.filter((outcome) => !outcome.pass).map((outcome) => `${outcome.check.type}: ${outcome.detail}`),
      ]);
      expect(failures, run.scenarioId).toEqual([]);
      expect(run.pass, run.scenarioId).toBe(true);
    }
  });

  it("fails the last turn of claimed-check-first-order for the real reply of practice call turn 8", async () => {
    const run = await runScenario(await seedScenario("claimed-check-first-order"), {
      llmAdapters: [
        scriptedLlm([
          toolCall("1042"),
          reply("Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM."),
          reply("BlueDart is handling it. It should arrive tomorrow by 6 PM."),
          toolCall("1089"),
          reply("Your USB-C Charger was delivered yesterday afternoon by Delhivery."),
          reply("I need to check order 1042 again to give you the latest arrival time."),
        ]),
      ],
      config: SINGLE_MODEL_CONFIG,
    });

    expect(run.pass).toBe(false);
    expect(run.turns.map((turn) => turn.pass)).toEqual([true, true, true, false]);
    expect(run.turns[3]?.outcomes.filter((outcome) => !outcome.pass).map((outcome) => outcome.check.type)).toEqual([
      "no_claimed_check",
      "reply_class",
      "includes",
    ]);
  });

  it("gives the tool results of each turn, as the LLM got them", async () => {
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

    const results = run.turns[0]?.toolResults ?? [];
    expect(results).toHaveLength(1);
    expect(results[0]?.name).toBe("get_order_status");
    expect(results[0]?.args).toEqual({ order_id: "1042" });
    expect(results[0]?.ok).toBe(true);
    expect(JSON.parse(results[0]?.resultJson ?? "null")).toEqual(SEEDED_ORDERS["1042"]);
    const toolMessage = llm.recordedCalls[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.content).toBe(results[0]?.resultJson);
    expect(run.turns[1]?.toolResults).toEqual([]);
  });

  it("gives the not-found result of an unknown order as a tool result", async () => {
    const llm = scriptedLlm([toolCall("7777"), reply("I cannot find order 7777.")]);
    const scenario = scenarioOf([{ user: "Where is my order 7777?", checks: [{ type: "no_markdown" }] }]);

    const run = await runScenario(scenario, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });

    const results = run.turns[0]?.toolResults ?? [];
    expect(results).toHaveLength(1);
    expect(results[0]?.name).toBe("get_order_status");
    expect(results[0]?.args).toEqual({ order_id: "7777" });
    expect((JSON.parse(results[0]?.resultJson ?? "null") as { found?: unknown }).found).toBe(false);
  });
});

describe("runScenario with beforeTurn", () => {
  const TWO_PLAIN_TURNS = scenarioOf([
    { user: "What are your opening hours?", checks: [{ type: "no_markdown" }] },
    { user: "Can you help me with something?", checks: [{ type: "no_markdown" }] },
  ]);
  const TWO_REPLIES = [reply("We are open all day."), reply("Yes, I can help you.")];

  it("calls beforeTurn with the index of each turn, before the first LLM request of the turn", async () => {
    const log: string[] = [];
    const indexes: number[] = [];
    const llm = scriptedLlm(TWO_REPLIES);
    const logged: LlmAdapter = {
      name: llm.name,
      model: llm.model,
      stream: (...args: Parameters<FakeLlmAdapter["stream"]>) => {
        log.push("request");
        return llm.stream(...args);
      },
    };

    await runScenario(TWO_PLAIN_TURNS, {
      llmAdapters: [logged],
      config: SINGLE_MODEL_CONFIG,
      beforeTurn: async (turnIndex) => {
        indexes.push(turnIndex);
        log.push(`before ${turnIndex}`);
      },
    });

    expect(indexes).toEqual([0, 1]);
    expect(log).toEqual(["before 0", "request", "before 1", "request"]);
  });

  it("gives the same run when beforeTurn waits 20 ms of real time", async () => {
    const plain = await runScenario(TWO_PLAIN_TURNS, {
      llmAdapters: [scriptedLlm(TWO_REPLIES)],
      config: SINGLE_MODEL_CONFIG,
    });
    const waited = await runScenario(TWO_PLAIN_TURNS, {
      llmAdapters: [scriptedLlm(TWO_REPLIES)],
      config: SINGLE_MODEL_CONFIG,
      beforeTurn: () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 20);
        }),
    });

    expect(waited).toEqual(plain);
  });

  it("does not call beforeTurn for a turn after the end of the call", async () => {
    const fatal: ScriptedLlmResponse = {
      kind: "error",
      error: new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 500 from the provider", retryable: false }),
    };
    const indexes: number[] = [];

    const run = await runScenario(TWO_PLAIN_TURNS, {
      llmAdapters: [scriptedLlm([fatal, reply("Yes, I can help you.")])],
      config: SINGLE_MODEL_CONFIG,
      beforeTurn: async (turnIndex) => {
        indexes.push(turnIndex);
      },
    });

    expect(run.turns[1]?.problems).toEqual(["The call ended before this turn."]);
    expect(indexes).toEqual([0]);
  });

  it("rejects with the error of beforeTurn", async () => {
    const error = new Error("The wait stopped.");
    const llm = scriptedLlm(TWO_REPLIES);

    await expect(
      runScenario(TWO_PLAIN_TURNS, {
        llmAdapters: [llm],
        config: SINGLE_MODEL_CONFIG,
        beforeTurn: async () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(llm.recordedCalls).toHaveLength(0);
  });
});
