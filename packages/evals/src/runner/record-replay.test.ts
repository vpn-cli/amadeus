import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import { loadScenarios } from "../loader.js";
import { parseRecording, type Recording, serializeRecording } from "../replay/recording-store.js";
import type { Scenario } from "../scenario.js";
import { recordScenario, replayScenario } from "./record-replay.js";

const CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };
const MODEL = CONFIG.llmModels[0]?.model ?? "";
const RECORDED_AT = "2026-12-22T10:00:00.000Z";

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

function scriptedLlm(responses: readonly ScriptedLlmResponse[], model: string = MODEL): FakeLlmAdapter {
  return new FakeLlmAdapter({ scheduler: NO_TIMER, defaultLatencyMs: 0, model, responses });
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

async function seedScenario(id: string): Promise<Scenario> {
  const found = (await loadScenarios()).find((entry) => entry.scenario.id === id);
  if (found === undefined) {
    throw new Error(`Scenario ${id} not found`);
  }
  return found.scenario;
}

/** Writes the recording as file text and reads it back, as a record run and a later replay run do. */
function throughFileText(recording: Recording | null): Recording {
  if (recording === null) {
    throw new Error("Expected a recording");
  }
  const parsed = parseRecording(JSON.parse(serializeRecording(recording)));
  if (!parsed.ok) {
    throw new Error(parsed.issues.join("\n"));
  }
  return parsed.recording;
}

const SEED_RESPONSES: Readonly<Record<string, readonly ScriptedLlmResponse[]>> = {
  "order-status-basic": [
    toolCall("1042"),
    reply("Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM."),
  ],
  "near-miss-shipping-time": [reply("Standard shipping usually takes three to five business days.")],
  "claimed-check-first-order": [
    toolCall("1042"),
    reply("Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM."),
    reply("BlueDart is handling it. It should arrive tomorrow by 6 PM."),
    toolCall("1089"),
    reply("Your USB-C Charger was delivered yesterday afternoon by Delhivery."),
    reply("Your first order, the wireless headphones, should arrive tomorrow by 6 PM."),
  ],
};

describe("recordScenario and replayScenario", () => {
  it.each(Object.keys(SEED_RESPONSES))("gives equal results for a record run and a replay run of %s", async (id) => {
    const scenario = await seedScenario(id);
    const responses = SEED_RESPONSES[id] ?? [];

    const recorded = await recordScenario(scenario, {
      llmAdapters: [scriptedLlm(responses)],
      config: CONFIG,
      recordedAt: RECORDED_AT,
    });
    const replayed = await replayScenario(scenario, throughFileText(recorded.recording), { config: CONFIG });

    expect(recorded.problems).toEqual([]);
    expect(recorded.run.pass).toBe(true);
    expect(recorded.recording?.entries).toHaveLength(responses.length);
    expect(recorded.recording?.scenarioId).toBe(id);
    expect(recorded.recording?.recordedAt).toBe(RECORDED_AT);
    expect(replayed.run).toEqual(recorded.run);
    expect(replayed.misses).toEqual([]);
    expect(replayed.unusedEntryCount).toBe(0);
  });

  it("gives equal results for two replay runs of one recording", async () => {
    const scenario = await seedScenario("claimed-check-first-order");
    const recorded = await recordScenario(scenario, {
      llmAdapters: [scriptedLlm(SEED_RESPONSES["claimed-check-first-order"] ?? [])],
      config: CONFIG,
      recordedAt: RECORDED_AT,
    });
    const recording = throughFileText(recorded.recording);

    const first = await replayScenario(scenario, recording, { config: CONFIG });
    const second = await replayScenario(scenario, recording, { config: CONFIG });

    expect(second).toEqual(first);
    expect(first.run.turns).toHaveLength(4);
  });

  it("reports a miss and fails the run when the system prompt changed after the record run", async () => {
    const scenario = await seedScenario("order-status-basic");
    const recorded = await recordScenario(scenario, {
      llmAdapters: [scriptedLlm(SEED_RESPONSES["order-status-basic"] ?? [])],
      config: CONFIG,
      recordedAt: RECORDED_AT,
    });

    const replayed = await replayScenario(scenario, throughFileText(recorded.recording), {
      config: CONFIG,
      systemPrompt: "You are a new agent.",
    });

    const reason = "The first difference from recorded request 1 is message 0 (system).";
    expect(replayed.misses.map((miss) => [miss.requestNumber, miss.model, miss.reason])).toEqual([[1, MODEL, reason]]);
    expect(replayed.unusedEntryCount).toBe(2);
    expect(replayed.run.pass).toBe(false);
    expect(replayed.run.turns[0]?.result).toEqual({ reply: "", toolCalls: [] });
    expect(replayed.run.turns[0]?.problems).toContain(
      `LLM request 1 of the turn (${MODEL}) gave an error: No recording for LLM request 1 of scenario "order-status-basic" (model ${MODEL}). ${reason} Record the scenario again.`,
    );
  });

  it("reports a miss when the user text of the scenario changed after the record run", async () => {
    const scenario = await seedScenario("near-miss-shipping-time");
    const recorded = await recordScenario(scenario, {
      llmAdapters: [scriptedLlm(SEED_RESPONSES["near-miss-shipping-time"] ?? [])],
      config: CONFIG,
      recordedAt: RECORDED_AT,
    });
    const changed: Scenario = {
      ...scenario,
      turns: scenario.turns.map((turn) => ({ ...turn, user: `${turn.user} Please answer in one sentence.` })),
    };

    const replayed = await replayScenario(changed, throughFileText(recorded.recording), { config: CONFIG });

    expect(replayed.run.pass).toBe(false);
    expect(replayed.misses.map((miss) => miss.reason)).toEqual([
      "The first difference from recorded request 1 is message 1 (user).",
    ]);
  });

  it("rejects a recording of another scenario", async () => {
    const scenario = await seedScenario("order-status-basic");
    const other: Recording = { version: 1, scenarioId: "near-miss-shipping-time", recordedAt: RECORDED_AT, entries: [] };

    await expect(replayScenario(scenario, other, { config: CONFIG })).rejects.toThrow(
      'The recording is for scenario "near-miss-shipping-time", not for scenario "order-status-basic"',
    );
  });

  it("gives no recording when an LLM request of the record run gave an error", async () => {
    const scenario = await seedScenario("near-miss-shipping-time");
    const error = new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 429", retryable: true });

    const recorded = await recordScenario(scenario, {
      llmAdapters: [scriptedLlm([{ kind: "error", error }])],
      config: CONFIG,
      recordedAt: RECORDED_AT,
    });

    expect(recorded.recording).toBeNull();
    expect(recorded.problems).toEqual([`Request 1 (${MODEL}): the LLM gave an error (HTTP 429).`]);
    expect(recorded.run.pass).toBe(false);
  });

  it("rejects LLM adapters with models that do not agree with the session config", async () => {
    const scenario = await seedScenario("near-miss-shipping-time");

    await expect(
      recordScenario(scenario, { llmAdapters: [scriptedLlm([], "another-model")], config: CONFIG, recordedAt: RECORDED_AT }),
    ).rejects.toThrow(`The models of the LLM adapters (another-model) must be the models of config.llmModels (${MODEL})`);
    await expect(
      recordScenario(scenario, { llmAdapters: [scriptedLlm([])], recordedAt: RECORDED_AT }),
    ).rejects.toThrow("must be the models of config.llmModels");
  });
});

describe("recordScenario with stopAfterIncompleteStream", () => {
  const RATE_LIMIT: ScriptedLlmResponse = {
    kind: "error",
    error: new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 429", retryable: true }),
  };

  /** One scripted adapter for each model of the default session config. Only the first adapter has responses. */
  function defaultAdapters(responses: readonly ScriptedLlmResponse[]): FakeLlmAdapter[] {
    return DEFAULT_SESSION_CONFIG.llmModels.map((entry, index) => scriptedLlm(index === 0 ? responses : [], entry.model));
  }

  function callCounts(adapters: readonly FakeLlmAdapter[]): number[] {
    return adapters.map((adapter) => adapter.recordedCalls.length);
  }

  it("sends no request after the first stream that is not complete in claimed-check-first-order", async () => {
    const scenario = await seedScenario("claimed-check-first-order");
    const responses = [toolCall("1042"), reply("Your wireless headphones arrive tomorrow by 6 PM."), RATE_LIMIT];

    const plainAdapters = defaultAdapters(responses);
    const plain = await recordScenario(scenario, { llmAdapters: plainAdapters, recordedAt: RECORDED_AT });
    const stopAdapters = defaultAdapters(responses);
    const stopped = await recordScenario(scenario, {
      llmAdapters: stopAdapters,
      recordedAt: RECORDED_AT,
      stopAfterIncompleteStream: true,
    });

    expect(callCounts(plainAdapters)).toEqual([5, 1, 0, 0]);
    expect(plain.recording).toBeNull();
    expect(callCounts(stopAdapters)).toEqual([3, 0, 0, 0]);
    expect(stopped.recording).toBeNull();
    expect(stopped.problems).toHaveLength(1);
    expect(stopped.problems[0]?.startsWith("Request 3 (")).toBe(true);
    expect(stopAdapters[0]?.recordedCalls.map((call) => call.toolChoice)).toEqual(["required", "auto", "auto"]);
  });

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
  });

  it("gives the same recording for complete streams of order-status-basic", async () => {
    const scenario = await seedScenario("order-status-basic");
    const responses = SEED_RESPONSES["order-status-basic"] ?? [];

    const plain = await recordScenario(scenario, { llmAdapters: defaultAdapters(responses), recordedAt: RECORDED_AT });
    const stopped = await recordScenario(scenario, {
      llmAdapters: defaultAdapters(responses),
      recordedAt: RECORDED_AT,
      stopAfterIncompleteStream: true,
    });

    expect(plain.recording).not.toBeNull();
    expect(stopped.problems).toEqual([]);
    expect(stopped.recording).toEqual(plain.recording);
  });
});
