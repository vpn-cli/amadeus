import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { SessionRuntime } from "@amadeus/server/src/runtime/session-runtime.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Scenario } from "../scenario.js";
import { runScenario, runSession, type SessionTurnRun } from "./run-scenario.js";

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

function toolCall(orderId: string): ScriptedLlmResponse {
  return {
    kind: "tool_call",
    calls: [{ id: `call-${orderId}`, name: "get_order_status", argumentsJson: JSON.stringify({ order_id: orderId }) }],
  };
}

function reply(text: string): ScriptedLlmResponse {
  return { kind: "reply", text };
}

/** Gives the texts in sequence, then `null`. */
function textsOf(texts: readonly string[]): (turnIndex: number) => Promise<string | null> {
  return (turnIndex) => Promise.resolve(texts[turnIndex] ?? null);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runSession", () => {
  it("gives the text of nextUserText as the last user message of the first LLM request of the turn", async () => {
    const llm = scriptedLlm([toolCall("1042"), reply("Your wireless headphones arrive tomorrow by 6 PM.")]);

    const run = await runSession(
      { id: "lazy-text", maxTurns: 1, nextUserText: textsOf(["Where is my order 1042?"]) },
      { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
    );

    expect(llm.recordedCalls).toHaveLength(2);
    expect(llm.recordedCalls[0]?.messages.at(-1)).toEqual({ role: "user", content: "Where is my order 1042?" });
    expect(run.end).toBe("turn_maximum");
    expect(run.turns).toHaveLength(1);
    expect(run.turns[0]?.user).toBe("Where is my order 1042?");
    expect(run.turns[0]?.result).toEqual({
      reply: "Your wireless headphones arrive tomorrow by 6 PM.",
      toolCalls: [{ name: "get_order_status", args: { order_id: "1042" } }],
    });
    expect(run.turns[0]?.agentText).toBe("Your wireless headphones arrive tomorrow by 6 PM.");
    expect(run.turns[0]?.toolResults).toHaveLength(1);
    expect(run.turns[0]?.toolResults[0]?.resultJson).toContain("Wireless Headphones");
    expect(run.turns[0]?.problems).toEqual([]);
  });

  it("gives the earlier turns to nextUserText, so a later user text can contain an earlier agent reply", async () => {
    const llm = scriptedLlm([reply("Which order do you mean?"), reply("Thank you.")]);
    const seen: string[][] = [];

    const run = await runSession(
      {
        id: "earlier-turns",
        maxTurns: 2,
        nextUserText: (turnIndex, earlier) => {
          seen.push(earlier.map((turn) => turn.agentText));
          const first = earlier[0];
          return Promise.resolve(turnIndex === 0 || first === undefined ? "Hello there." : `You said: ${first.agentText}`);
        },
      },
      { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
    );

    expect(seen).toEqual([[], ["Which order do you mean?"]]);
    expect(run.turns.map((turn) => turn.user)).toEqual(["Hello there.", "You said: Which order do you mean?"]);
    expect(llm.recordedCalls[1]?.messages.at(-1)).toEqual({
      role: "user",
      content: "You said: Which order do you mean?",
    });
    expect(run.end).toBe("turn_maximum");
  });

  it("ends with user_end when nextUserText gives null, and sends no LLM request after it", async () => {
    const llm = scriptedLlm([reply("I can help with an order."), reply("This reply must not be used.")]);
    const calls: number[] = [];

    const run = await runSession(
      {
        id: "user-end",
        maxTurns: 3,
        nextUserText: (turnIndex) => {
          calls.push(turnIndex);
          return Promise.resolve(turnIndex === 0 ? "Hello." : null);
        },
      },
      { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
    );

    expect(run.end).toBe("user_end");
    expect(run.turns).toHaveLength(1);
    expect(calls).toEqual([0, 1]);
    expect(llm.recordedCalls).toHaveLength(1);
  });

  it("ends with turn_maximum after maxTurns turns, and calls nextUserText maxTurns times", async () => {
    const llm = scriptedLlm([reply("One."), reply("Two."), reply("Three.")]);
    let calls = 0;

    const run = await runSession(
      {
        id: "turn-maximum",
        maxTurns: 3,
        nextUserText: (turnIndex) => {
          calls += 1;
          return Promise.resolve(`Hello number ${turnIndex + 1}.`);
        },
      },
      { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
    );

    expect(run.end).toBe("turn_maximum");
    expect(calls).toBe(3);
    expect(run.turns.map((turn) => turn.user)).toEqual(["Hello number 1.", "Hello number 2.", "Hello number 3."]);
    expect(run.turns.map((turn) => turn.agentText)).toEqual(["One.", "Two.", "Three."]);
    expect(llm.recordedCalls).toHaveLength(3);
    for (const maxTurns of [0, -1, 1.5, Number.NaN]) {
      await expect(
        runSession({ id: "bad-maximum", maxTurns, nextUserText: textsOf(["Hello."]) }, { llmAdapters: [llm] }),
      ).rejects.toBeInstanceOf(RangeError);
    }
  }, 30_000);

  it("calls beforeTurn after nextUserText, and only for a turn that runs", async () => {
    const llm = scriptedLlm([reply("One."), reply("Two.")]);
    const log: string[] = [];

    const run = await runSession(
      {
        id: "before-turn",
        maxTurns: 4,
        nextUserText: (turnIndex) => {
          log.push(`next:${turnIndex}`);
          return Promise.resolve(turnIndex < 2 ? `Turn ${turnIndex + 1} text.` : null);
        },
      },
      {
        llmAdapters: [llm],
        config: SINGLE_MODEL_CONFIG,
        beforeTurn: (turnIndex) => {
          log.push(`before:${turnIndex}:requests=${llm.recordedCalls.length}`);
          return Promise.resolve();
        },
      },
    );

    expect(log).toEqual(["next:0", "before:0:requests=0", "next:1", "before:1:requests=1", "next:2"]);
    expect(run.end).toBe("user_end");
  });

  it("closes the session and rejects with the error of nextUserText", async () => {
    const close = vi.spyOn(SessionRuntime.prototype, "close");
    const llm = scriptedLlm([reply("Hi."), reply("This reply must not be used.")]);
    const failure = new Error("The caller model failed.");

    await expect(
      runSession(
        {
          id: "caller-rejects",
          maxTurns: 3,
          nextUserText: (turnIndex) => (turnIndex === 1 ? Promise.reject(failure) : Promise.resolve("Hello.")),
        },
        { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
      ),
    ).rejects.toBe(failure);

    expect(close).toHaveBeenCalledTimes(1);
    expect(llm.recordedCalls).toHaveLength(1);

    await expect(
      runSession(
        { id: "empty-text", maxTurns: 2, nextUserText: textsOf(["   "]) },
        { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG },
      ),
    ).rejects.toThrow(/empty user text/);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("gives the same turns as runScenario for the same user texts and LLM responses", async () => {
    const responses = (): ScriptedLlmResponse[] => [
      toolCall("1042"),
      reply("It arrives tomorrow by 6 PM."),
      reply("Tomorrow by 6 PM."),
    ];
    const scenario: Scenario = {
      version: 1,
      id: "same-turns",
      title: "Same turns",
      tags: ["test"],
      timezone: "Europe/Berlin",
      now: "2026-03-01T08:00:00+01:00",
      orders: { "1042": { status: "in_transit", item: "Wireless Headphones", carrier: "BlueDart", eta: "tomorrow by 6 PM" } },
      turns: [
        { user: "Where is my order 1042?", checks: [{ type: "no_markdown" }] },
        { user: "And when exactly?", checks: [{ type: "no_markdown" }] },
      ],
    };

    const scenarioLlm = scriptedLlm(responses());
    const fromScenario = await runScenario(scenario, { llmAdapters: [scenarioLlm], config: SINGLE_MODEL_CONFIG });
    const sessionLlm = scriptedLlm(responses());
    const fromSession = await runSession(
      {
        id: scenario.id,
        ...(scenario.timezone !== undefined ? { timezone: scenario.timezone } : {}),
        ...(scenario.now !== undefined ? { now: scenario.now } : {}),
        ...(scenario.orders !== undefined ? { orders: scenario.orders } : {}),
        maxTurns: scenario.turns.length,
        nextUserText: textsOf(scenario.turns.map((turn) => turn.user)),
      },
      { llmAdapters: [sessionLlm], config: SINGLE_MODEL_CONFIG },
    );

    const withoutGrades = fromScenario.turns.map(
      (turn): SessionTurnRun => ({
        user: turn.user,
        result: turn.result,
        agentText: turn.agentText,
        llmRequests: turn.llmRequests,
        toolResults: turn.toolResults,
        problems: turn.problems,
      }),
    );
    expect(fromSession.end).toBe("turn_maximum");
    expect(fromSession.turns).toEqual(withoutGrades);
    expect(sessionLlm.recordedCalls).toEqual(scenarioLlm.recordedCalls);
    expect(fromScenario.pass).toBe(true);
  }, 30_000);
});
