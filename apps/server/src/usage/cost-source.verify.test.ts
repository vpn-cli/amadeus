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

// Locked verifier test (run 20261224-1535-usage, subtask S3). Do not edit.

const SOURCE = "https://example.test/prices";
const SESSION_ID = "cdcdcdcd-0000-4000-8000-000000000003";

function row(
  key: UsageKey,
  counters: Partial<UsageCounters>,
  marks: UsageSourceMarks = {},
): TurnUsageRow {
  return { ...key, ...ZERO_USAGE_COUNTERS, ...counters, ...marks };
}

const TABLE: PriceTable = parsePriceTable({
  version: 1,
  currency: "USD",
  entries: [
    {
      stage: "stt",
      provider: "test",
      model: "test-stt-model",
      adapter: "fake-stt",
      unit: "usd_per_audio_minute",
      price: 0.006,
      sourceUrl: SOURCE,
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
      sourceUrl: SOURCE,
      checkedOn: "2026-12-24",
    },
    {
      stage: "tts",
      provider: "test",
      model: "test-tts-model",
      adapter: "fake-tts",
      unit: "usd_per_thousand_characters",
      price: 0.03,
      sourceUrl: SOURCE,
      checkedOn: "2026-12-24",
    },
  ],
});

const stt = (turnId: number): UsageKey => ({ turnId, stage: "stt", adapter: "fake-stt", model: "" });
const tts = (turnId: number): UsageKey => ({ turnId, stage: "tts", adapter: "fake-tts", model: "" });
const llm = (turnId: number): UsageKey => ({ turnId, stage: "llm", adapter: "fake-llm", model: "fake-qwen" });

/** The 4 rows of the seed tool, in a different sequence than the report. */
const SEED_ROWS: readonly TurnUsageRow[] = [
  row(tts(2), { ttsChars: 31 }),
  row(stt(2), { sttAudioMs: 1300 }),
  row(tts(1), { ttsChars: 33 }, { ttsSource: "adapter" }),
  row(stt(1), { sttAudioMs: 10_000 }, { sttSource: "adapter" }),
];

function report(rows: readonly TurnUsageRow[]): CallCostReport {
  return {
    sessionId: SESSION_ID,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_060_000,
    usage: rows,
    usageTotals: sumUsageCounters(rows),
    cost: computeCallCost(rows, TABLE, 60_000),
  };
}

describe("cost report with the usage source", () => {
  it("gives one line for each stage, adapter, model and source, with adapter before pipeline", () => {
    const cost = computeCallCost(SEED_ROWS, TABLE, 60_000);
    expect(cost.lines.map((l) => [l.stage, l.adapter, l.source])).toEqual([
      ["stt", "fake-stt", "adapter"],
      ["stt", "fake-stt", "pipeline"],
      ["tts", "fake-tts", "adapter"],
      ["tts", "fake-tts", "pipeline"],
    ]);
    expect(cost.lines.map((l) => [l.sttAudioMs, l.ttsChars])).toEqual([
      [10_000, 0],
      [1300, 0],
      [0, 33],
      [0, 31],
    ]);
    const costs = cost.lines.map((l) => l.costUsd ?? Number.NaN);
    expect(costs[0]).toBeCloseTo(0.001, 9);
    expect(costs[1]).toBeCloseTo(0.00013, 9);
    expect(costs[2]).toBeCloseTo(0.00099, 9);
    expect(costs[3]).toBeCloseTo(0.00093, 9);
    expect(cost.totalUsd ?? Number.NaN).toBeCloseTo(0.00305, 9);
    expect(cost.usdPerMinute ?? Number.NaN).toBeCloseTo(0.00305, 9);
  });

  it("adds rows of the same source into one line, and an llm line has the source null", () => {
    const rows = [
      row(stt(1), { sttAudioMs: 300 }, { sttSource: "adapter" }),
      row(stt(2), { sttAudioMs: 700 }, { sttSource: "adapter" }),
      row(llm(1), { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      row(llm(2), { llmPromptTokens: 45, llmCompletionTokens: 22, llmRequests: 2 }),
    ];
    const cost = computeCallCost(rows, TABLE, 60_000);
    expect(cost.lines.map((l) => [l.stage, l.source])).toEqual([
      ["stt", "adapter"],
      ["llm", null],
    ]);
    expect(cost.lines[0]?.sttAudioMs).toBe(1000);
    expect(cost.lines[1]?.llmPromptTokens).toBe(65);
    expect(cost.lines[1]?.llmCompletionTokens).toBe(32);
    expect(cost.lines[1]?.llmRequests).toBe(3);
  });

  it("rows with no mark give one line for each stage with the source pipeline", () => {
    const rows = [
      row(stt(1), { sttAudioMs: 1100 }),
      row(stt(2), { sttAudioMs: 1300 }),
      row(tts(1), { ttsChars: 31 }),
      row(tts(2), { ttsChars: 31 }),
    ];
    const cost = computeCallCost(rows, TABLE, 60_000);
    expect(cost.lines.map((l) => [l.stage, l.source, l.sttAudioMs, l.ttsChars])).toEqual([
      ["stt", "pipeline", 2400, 0],
      ["tts", "pipeline", 0, 62],
    ]);
  });

  it("renderCallCostText prints the source on each STT line and TTS line, and not on the LLM line", () => {
    const lines = renderCallCostText(report(SEED_ROWS)).split("\n");
    expect(lines).toEqual([
      `Session: ${SESSION_ID}`,
      "Call duration: 60.000 s",
      "STT fake-stt: 10.000 s of audio (source: adapter), cost 0.001000 USD",
      "STT fake-stt: 1.300 s of audio (source: pipeline), cost 0.000130 USD",
      "TTS fake-tts: 33 characters (source: adapter), cost 0.000990 USD",
      "TTS fake-tts: 31 characters (source: pipeline), cost 0.000930 USD",
      "Total usage: 11.300 s of STT audio, 0 LLM prompt tokens, 0 LLM completion tokens, 64 TTS characters",
      "Total cost: 0.003050 USD",
      "Cost for each minute: 0.003050 USD",
    ]);

    const withLlm = renderCallCostText(
      report([
        ...SEED_ROWS,
        row(llm(1), { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      ]),
    ).split("\n");
    expect(withLlm).toContain(
      "LLM fake-llm fake-qwen: 20 prompt tokens, 10 completion tokens, 1 requests, 0 requests with no usage, cost 0.000040 USD",
    );
    expect(withLlm.filter((l) => l.startsWith("LLM ") && l.includes("(source:"))).toEqual([]);
  });
});
