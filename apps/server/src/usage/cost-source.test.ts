import { describe, expect, it } from "vitest";
import { computeCallCost } from "./cost.js";
import { parsePriceTable, type PriceTable } from "./price-table.js";
import { renderCallCostText, sumUsageCounters, type CallCostReport } from "./report.js";
import {
  ZERO_USAGE_COUNTERS,
  type TurnUsageRow,
  type UsageCounters,
  type UsageKey,
  type UsageSourceMarks,
} from "./types.js";

const SOURCE_URL = "https://example.test/prices";
const SESSION_ID = "eeeeeeee-0000-4000-8000-000000000005";
const CALL_MS = 60_000;

/** fake-stt: 0.006 USD for each audio minute. fake-tts: 0.03 USD for each 1000 characters. */
const PRICES: PriceTable = parsePriceTable({
  version: 1,
  currency: "USD",
  entries: [
    {
      stage: "stt",
      provider: "test",
      model: "test-stt",
      adapter: "fake-stt",
      unit: "usd_per_audio_minute",
      price: 0.006,
      sourceUrl: SOURCE_URL,
      checkedOn: "2026-12-24",
    },
    {
      stage: "llm",
      provider: "test",
      model: "fake-qwen",
      adapter: "fake-llm",
      unit: "usd_per_million_tokens",
      inputPrice: 1,
      outputPrice: 2,
      sourceUrl: SOURCE_URL,
      checkedOn: "2026-12-24",
    },
    {
      stage: "tts",
      provider: "test",
      model: "test-tts",
      adapter: "fake-tts",
      unit: "usd_per_thousand_characters",
      price: 0.03,
      sourceUrl: SOURCE_URL,
      checkedOn: "2026-12-24",
    },
  ],
});

function usageRow(
  key: UsageKey,
  counters: Partial<UsageCounters>,
  marks: UsageSourceMarks = {},
): TurnUsageRow {
  return { ...key, ...ZERO_USAGE_COUNTERS, ...counters, ...marks };
}

function sttKey(turnId: number): UsageKey {
  return { turnId, stage: "stt", adapter: "fake-stt", model: "" };
}
function ttsKey(turnId: number): UsageKey {
  return { turnId, stage: "tts", adapter: "fake-tts", model: "" };
}
function llmKey(turnId: number): UsageKey {
  return { turnId, stage: "llm", adapter: "fake-llm", model: "fake-qwen" };
}

/** The 4 rows of the seed tool of the run: 2 rows with an adapter mark and 2 rows with no mark. */
const SEED_ROWS: readonly TurnUsageRow[] = [
  usageRow(sttKey(1), { sttAudioMs: 10_000 }, { sttSource: "adapter" }),
  usageRow(sttKey(2), { sttAudioMs: 1300 }),
  usageRow(ttsKey(1), { ttsChars: 33 }, { ttsSource: "adapter" }),
  usageRow(ttsKey(2), { ttsChars: 31 }),
];

function makeReport(rows: readonly TurnUsageRow[]): CallCostReport {
  return {
    sessionId: SESSION_ID,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_000_000 + CALL_MS,
    usage: rows,
    usageTotals: sumUsageCounters(rows),
    cost: computeCallCost(rows, PRICES, CALL_MS),
  };
}

describe("computeCallCost with the usage source", () => {
  it("gives one line for each stage and source of the 4 seed rows, with the costs", () => {
    const cost = computeCallCost(SEED_ROWS, PRICES, CALL_MS);
    expect(cost.lines.map((line) => [line.stage, line.source])).toEqual([
      ["stt", "adapter"],
      ["stt", "pipeline"],
      ["tts", "adapter"],
      ["tts", "pipeline"],
    ]);
    // Hand calculation:
    // 10000 / 60000 * 0.006 = 0.001 USD. 1300 / 60000 * 0.006 = 0.00013 USD.
    // 33 / 1000 * 0.03 = 0.00099 USD. 31 / 1000 * 0.03 = 0.00093 USD.
    // Total 0.00305 USD in 60 s, so 0.00305 USD for each minute.
    expect(cost.lines[0]?.costUsd).toBeCloseTo(0.001, 9);
    expect(cost.lines[1]?.costUsd).toBeCloseTo(0.00013, 9);
    expect(cost.lines[2]?.costUsd).toBeCloseTo(0.00099, 9);
    expect(cost.lines[3]?.costUsd).toBeCloseTo(0.00093, 9);
    expect(cost.totalUsd).toBeCloseTo(0.00305, 9);
    expect(cost.usdPerMinute).toBeCloseTo(0.00305, 9);
  });

  it("puts the adapter line before the pipeline line when the rows come in a different sequence", () => {
    const cost = computeCallCost([...SEED_ROWS].reverse(), PRICES, CALL_MS);
    expect(cost.lines.map((line) => [line.stage, line.source, line.sttAudioMs, line.ttsChars])).toEqual([
      ["stt", "adapter", 10_000, 0],
      ["stt", "pipeline", 1300, 0],
      ["tts", "adapter", 0, 33],
      ["tts", "pipeline", 0, 31],
    ]);
  });

  it("gives one llm line with the source null for 2 llm rows of the same adapter and model", () => {
    const rows = [
      usageRow(llmKey(1), { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      usageRow(llmKey(2), { llmPromptTokens: 45, llmCompletionTokens: 22, llmRequests: 2 }),
    ];
    const cost = computeCallCost(rows, PRICES, CALL_MS);
    expect(cost.lines).toHaveLength(1);
    expect(cost.lines[0]?.stage).toBe("llm");
    expect(cost.lines[0]?.source).toBeNull();
    expect(cost.lines[0]?.llmPromptTokens).toBe(65);
    expect(cost.lines[0]?.llmCompletionTokens).toBe(32);
    expect(cost.lines[0]?.llmRequests).toBe(3);
    // (65 * 1 + 32 * 2) / 1e6 = 0.000129 USD.
    expect(cost.lines[0]?.costUsd).toBeCloseTo(0.000129, 12);
  });

  it("gives one line for each stage with the source pipeline for rows with no mark", () => {
    const rows = [
      usageRow(sttKey(1), { sttAudioMs: 1100 }),
      usageRow(ttsKey(1), { ttsChars: 31 }),
      usageRow(sttKey(2), { sttAudioMs: 1300 }),
      usageRow(ttsKey(2), { ttsChars: 31 }),
    ];
    const cost = computeCallCost(rows, PRICES, CALL_MS);
    expect(cost.lines.map((line) => [line.stage, line.source, line.sttAudioMs, line.ttsChars])).toEqual([
      ["stt", "pipeline", 2400, 0],
      ["tts", "pipeline", 0, 62],
    ]);
    expect(cost.lines[0]?.costUsd).toBeCloseTo(0.00024, 9);
    expect(cost.lines[1]?.costUsd).toBeCloseTo(0.00186, 9);
  });
});

describe("renderCallCostText with the usage source", () => {
  it("prints the source on each STT line and TTS line of the 4 seed rows", () => {
    const lines = renderCallCostText(makeReport(SEED_ROWS)).split("\n");
    expect(lines.slice(0, 2)).toEqual([`Session: ${SESSION_ID}`, "Call duration: 60.000 s"]);
    expect(lines.slice(2)).toEqual([
      "STT fake-stt: 10.000 s of audio (source: adapter), cost 0.001000 USD",
      "STT fake-stt: 1.300 s of audio (source: pipeline), cost 0.000130 USD",
      "TTS fake-tts: 33 characters (source: adapter), cost 0.000990 USD",
      "TTS fake-tts: 31 characters (source: pipeline), cost 0.000930 USD",
      "Total usage: 11.300 s of STT audio, 0 LLM prompt tokens, 0 LLM completion tokens, 64 TTS characters",
      "Total cost: 0.003050 USD",
      "Cost for each minute: 0.003050 USD",
    ]);
  });

  it("prints no source on the LLM line", () => {
    const rows = [
      ...SEED_ROWS,
      usageRow(llmKey(1), { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
    ];
    const lines = renderCallCostText(makeReport(rows)).split("\n");
    expect(lines.filter((line) => line.startsWith("LLM "))).toEqual([
      "LLM fake-llm fake-qwen: 20 prompt tokens, 10 completion tokens, 1 requests, 0 requests with no usage, cost 0.000040 USD",
    ]);
  });
});
