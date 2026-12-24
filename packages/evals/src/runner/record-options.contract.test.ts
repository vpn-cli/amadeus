import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError, type LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import { loadScenarios } from "../loader.js";
import type { Scenario } from "../scenario.js";
import { recordScenario } from "./record-replay.js";
import { runScenario } from "./run-scenario.js";

/**
 * Contract of the runner options of a live record run: `beforeTurn` of runScenario and
 * `stopAfterIncompleteStream` of recordScenario.
 */

const SINGLE_MODEL_CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };
const RECORDED_AT = "2026-12-24T10:00:00.000Z";
const TIMEOUT_MS = 60_000;

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

const RATE_LIMIT: ScriptedLlmResponse = {
  kind: "error",
  error: new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 429", retryable: true }),
};

const FATAL: ScriptedLlmResponse = {
  kind: "error",
  error: new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 500 from the provider", retryable: false }),
};

function scriptedLlm(responses: readonly ScriptedLlmResponse[], model?: string): FakeLlmAdapter {
  return new FakeLlmAdapter({ scheduler: NO_TIMER, defaultLatencyMs: 0, responses, ...(model === undefined ? {} : { model }) });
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

/** One scripted adapter for each model of the default session config. Only the first adapter has responses. */
function defaultAdapters(responses: readonly ScriptedLlmResponse[]): FakeLlmAdapter[] {
  return DEFAULT_SESSION_CONFIG.llmModels.map((entry, index) => scriptedLlm(index === 0 ? responses : [], entry.model));
}

function callCounts(adapters: readonly FakeLlmAdapter[]): number[] {
  return adapters.map((adapter) => adapter.recordedCalls.length);
}

async function seedScenario(id: string): Promise<Scenario> {
  const found = (await loadScenarios()).find((entry) => entry.scenario.id === id);
  if (found === undefined) {
    throw new Error(`Scenario ${id} not found`);
  }
  return found.scenario;
}

const TWO_PLAIN_TURNS: Scenario = {
  version: 1,
  id: "test-two-turns",
  title: "Two plain turns",
  tags: ["test"],
  turns: [
    { user: "What are your opening hours?", checks: [{ type: "no_markdown" }] },
    { user: "Can you help me with something?", checks: [{ type: "no_markdown" }] },
  ],
};

/** A scripted adapter that writes `request` to the event log for each stream call. */
function loggedLlm(responses: readonly ScriptedLlmResponse[], log: string[]): LlmAdapter {
  const llm = scriptedLlm(responses);
  return {
    name: llm.name,
    model: llm.model,
    stream: (...args: Parameters<FakeLlmAdapter["stream"]>) => {
      log.push("request");
      return llm.stream(...args);
    },
  };
}

describe("runScenario with beforeTurn", () => {
  it("calls beforeTurn with the index of each turn, before the first LLM request of the turn", async () => {
      const log: string[] = [];
      const indexes: number[] = [];

      await runScenario(TWO_PLAIN_TURNS, {
        llmAdapters: [loggedLlm([reply("We are open all day."), reply("Yes, I can help you.")], log)],
        config: SINGLE_MODEL_CONFIG,
        beforeTurn: async (turnIndex) => {
          indexes.push(turnIndex);
          log.push(`before ${turnIndex}`);
        },
      });

      expect(indexes).toEqual([0, 1]);
      expect(log).toEqual(["before 0", "request", "before 1", "request"]);
    }, TIMEOUT_MS);

  it("gives the same run when beforeTurn waits 20 ms of real time", async () => {
      const responses = [reply("We are open all day."), reply("Yes, I can help you.")];

      const plain = await runScenario(TWO_PLAIN_TURNS, { llmAdapters: [scriptedLlm(responses)], config: SINGLE_MODEL_CONFIG });
      const waited = await runScenario(TWO_PLAIN_TURNS, {
        llmAdapters: [scriptedLlm(responses)],
        config: SINGLE_MODEL_CONFIG,
        beforeTurn: () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
      });

      expect(waited).toEqual(plain);
    }, TIMEOUT_MS);

  it("does not call beforeTurn for a turn after the end of the call", async () => {
      const indexes: number[] = [];

      const run = await runScenario(TWO_PLAIN_TURNS, {
        llmAdapters: [scriptedLlm([FATAL, reply("Yes, I can help you.")])],
        config: SINGLE_MODEL_CONFIG,
        beforeTurn: async (turnIndex) => {
          indexes.push(turnIndex);
        },
      });

      expect(run.turns[1]?.problems).toEqual(["The call ended before this turn."]);
      expect(indexes).toEqual([0]);
    }, TIMEOUT_MS);

  it("rejects with the error of beforeTurn", async () => {
      const error = new Error("The wait stopped.");

      await expect(
        runScenario(TWO_PLAIN_TURNS, {
          llmAdapters: [scriptedLlm([reply("We are open all day."), reply("Yes, I can help you.")])],
          config: SINGLE_MODEL_CONFIG,
          beforeTurn: async () => {
            throw error;
          },
        }),
      ).rejects.toBe(error);
    }, TIMEOUT_MS);
});

describe("recordScenario with stopAfterIncompleteStream", () => {
  it("sends no request after the first stream that is not complete in claimed-check-first-order", async () => {
      const scenario = await seedScenario("claimed-check-first-order");
      const responses = [toolCall("1042"), reply("Your wireless headphones arrive tomorrow by 6 PM."), RATE_LIMIT];

      const plainAdapters = defaultAdapters(responses);
      await recordScenario(scenario, { llmAdapters: plainAdapters, recordedAt: RECORDED_AT });
      const stopAdapters = defaultAdapters(responses);
      const stopped = await recordScenario(scenario, {
        llmAdapters: stopAdapters,
        recordedAt: RECORDED_AT,
        stopAfterIncompleteStream: true,
      });

      expect(callCounts(plainAdapters)).toEqual([5, 1, 0, 0]);
      expect(callCounts(stopAdapters)).toEqual([3, 0, 0, 0]);
      expect(stopped.recording).toBeNull();
      expect(stopped.problems).toHaveLength(1);
      expect(stopped.problems[0]?.startsWith("Request 3 (")).toBe(true);
      expect(stopAdapters[0]?.recordedCalls.map((call) => call.toolChoice)).toEqual(["required", "auto", "auto"]);
    }, TIMEOUT_MS);

  it("sends no failover request after an error of the first request of near-miss-shipping-time", async () => {
      const scenario = await seedScenario("near-miss-shipping-time");

      const plainAdapters = defaultAdapters([RATE_LIMIT]);
      await recordScenario(scenario, { llmAdapters: plainAdapters, recordedAt: RECORDED_AT });
      const stopAdapters = defaultAdapters([RATE_LIMIT]);
      const stopped = await recordScenario(scenario, {
        llmAdapters: stopAdapters,
        recordedAt: RECORDED_AT,
        stopAfterIncompleteStream: true,
      });

      expect(callCounts(plainAdapters)).toEqual([1, 1, 0, 0]);
      expect(callCounts(stopAdapters)).toEqual([1, 0, 0, 0]);
      expect(stopped.recording).toBeNull();
      expect(stopped.problems).toHaveLength(1);
    }, TIMEOUT_MS);

  it("gives the same recording for complete streams of order-status-basic", async () => {
      const scenario = await seedScenario("order-status-basic");
      const responses = [toolCall("1042"), reply("Your wireless headphones are in transit and arrive tomorrow by 6 PM.")];

      const plain = await recordScenario(scenario, { llmAdapters: defaultAdapters(responses), recordedAt: RECORDED_AT });
      const stopped = await recordScenario(scenario, {
        llmAdapters: defaultAdapters(responses),
        recordedAt: RECORDED_AT,
        stopAfterIncompleteStream: true,
      });

      expect(plain.recording).not.toBeNull();
      expect(stopped.problems).toEqual([]);
      expect(stopped.recording).toEqual(plain.recording);
    }, TIMEOUT_MS);
});
