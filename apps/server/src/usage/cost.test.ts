import { describe, expect, it } from "vitest";
import { computeCallCost, findPriceEntry } from "./cost.js";
import { parsePriceTable, type PriceTable } from "./price-table.js";
import {
  compareUsageKeys,
  USAGE_STAGES,
  ZERO_USAGE_COUNTERS,
  type TurnUsageRow,
  type UsageCounters,
  type UsageKey,
} from "./types.js";

// Locked verifier test (run 20261223-2357-cost, subtask S1). Do not edit.

const SOURCE = "https://example.test/prices";

function row(key: UsageKey, counters: Partial<UsageCounters> = {}): TurnUsageRow {
  return { ...key, ...ZERO_USAGE_COUNTERS, ...counters };
}

function makeTable(entries: readonly Record<string, unknown>[]): PriceTable {
  return parsePriceTable({ version: 1, currency: "USD", entries });
}

const STT_ENTRY = {
  stage: "stt",
  provider: "test",
  model: "test-stt-model",
  adapter: "fake-stt",
  unit: "usd_per_audio_minute",
  price: 0.006,
  sourceUrl: SOURCE,
  checkedOn: "2026-12-24",
};
const LLM_ENTRY = {
  stage: "llm",
  provider: "test",
  model: "fake-qwen",
  adapter: "fake-llm",
  unit: "usd_per_million_tokens",
  inputPrice: 1,
  outputPrice: 2,
  sourceUrl: SOURCE,
  checkedOn: "2026-12-24",
};
const TTS_ENTRY = {
  stage: "tts",
  provider: "test",
  model: "test-tts-model",
  adapter: "fake-tts",
  unit: "usd_per_thousand_characters",
  price: 0.03,
  sourceUrl: SOURCE,
  checkedOn: "2026-12-24",
};

const TEST_TABLE = makeTable([STT_ENTRY, LLM_ENTRY, TTS_ENTRY]);

describe("types", () => {
  it("has the 3 stages and zero counters", () => {
    expect([...USAGE_STAGES]).toEqual(["stt", "llm", "tts"]);
    expect(ZERO_USAGE_COUNTERS).toEqual({
      sttAudioMs: 0,
      llmPromptTokens: 0,
      llmCompletionTokens: 0,
      llmRequests: 0,
      llmRequestsWithoutUsage: 0,
      ttsChars: 0,
    });
  });

  it("compareUsageKeys sorts by turn, stage, adapter and model", () => {
    const keys: UsageKey[] = [
      { turnId: 2, stage: "stt", adapter: "a", model: "" },
      { turnId: 1, stage: "tts", adapter: "a", model: "" },
      { turnId: 1, stage: "llm", adapter: "b", model: "m1" },
      { turnId: 1, stage: "llm", adapter: "a", model: "m2" },
      { turnId: 1, stage: "llm", adapter: "a", model: "m1" },
      { turnId: 1, stage: "stt", adapter: "z", model: "" },
    ];
    const sorted = [...keys].sort(compareUsageKeys);
    expect(sorted).toEqual([
      { turnId: 1, stage: "stt", adapter: "z", model: "" },
      { turnId: 1, stage: "llm", adapter: "a", model: "m1" },
      { turnId: 1, stage: "llm", adapter: "a", model: "m2" },
      { turnId: 1, stage: "llm", adapter: "b", model: "m1" },
      { turnId: 1, stage: "tts", adapter: "a", model: "" },
      { turnId: 2, stage: "stt", adapter: "a", model: "" },
    ]);
    const k = { turnId: 1, stage: "llm", adapter: "a", model: "m1" } as const;
    expect(compareUsageKeys(k, { ...k })).toBe(0);
    expect(compareUsageKeys(keys[0]!, keys[1]!)).toBeGreaterThan(0);
    expect(compareUsageKeys(keys[1]!, keys[0]!)).toBeLessThan(0);
  });
});

describe("computeCallCost", () => {
  it("computes the cost of each stage and the total by hand for a test price table", () => {
    const rows: TurnUsageRow[] = [
      row({ turnId: 1, stage: "stt", adapter: "fake-stt", model: "" }, { sttAudioMs: 1100 }),
      row(
        { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" },
        { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 },
      ),
      row({ turnId: 1, stage: "tts", adapter: "fake-tts", model: "" }, { ttsChars: 31 }),
      row({ turnId: 2, stage: "stt", adapter: "fake-stt", model: "" }, { sttAudioMs: 1300 }),
      row(
        { turnId: 2, stage: "llm", adapter: "fake-llm", model: "fake-qwen" },
        { llmPromptTokens: 45, llmCompletionTokens: 22, llmRequests: 2 },
      ),
      row({ turnId: 2, stage: "tts", adapter: "fake-tts", model: "" }, { ttsChars: 31 }),
    ];
    // Give the rows in a mixed order: the result must not depend on it.
    const mixed = [rows[5]!, rows[1]!, rows[3]!, rows[0]!, rows[4]!, rows[2]!];

    const cost = computeCallCost(mixed, TEST_TABLE, 5750);

    expect(cost.lines.map((l) => [l.stage, l.adapter, l.model])).toEqual([
      ["stt", "fake-stt", ""],
      ["llm", "fake-llm", "fake-qwen"],
      ["tts", "fake-tts", ""],
    ]);
    const [stt, llm, tts] = cost.lines;

    // Hand calculation:
    // STT: (1100 + 1300) ms = 2400 ms; 2400 / 60000 * 0.006 = 0.00024 USD
    // LLM: 20 + 45 = 65 prompt, 10 + 22 = 32 completion; 65 / 1e6 * 1 + 32 / 1e6 * 2 = 0.000129 USD
    // TTS: 31 + 31 = 62 characters; 62 / 1000 * 0.03 = 0.00186 USD
    // Total: 0.00024 + 0.000129 + 0.00186 = 0.002229 USD
    // For each minute: 0.002229 / (5750 / 60000) = 0.02325913043478261 USD
    expect(stt).toMatchObject({
      sttAudioMs: 2400,
      llmPromptTokens: 0,
      llmCompletionTokens: 0,
      llmRequests: 0,
      llmRequestsWithoutUsage: 0,
      ttsChars: 0,
      unknownReason: null,
    });
    expect(llm).toMatchObject({
      sttAudioMs: 0,
      llmPromptTokens: 65,
      llmCompletionTokens: 32,
      llmRequests: 3,
      llmRequestsWithoutUsage: 0,
      ttsChars: 0,
      unknownReason: null,
    });
    expect(tts).toMatchObject({
      sttAudioMs: 0,
      llmPromptTokens: 0,
      llmCompletionTokens: 0,
      llmRequests: 0,
      llmRequestsWithoutUsage: 0,
      ttsChars: 62,
      unknownReason: null,
    });
    expect(stt?.price?.adapter).toBe("fake-stt");
    expect(llm?.price?.model).toBe("fake-qwen");
    expect(tts?.price?.adapter).toBe("fake-tts");

    expect(stt?.costUsd).toBeCloseTo(0.00024, 9);
    expect(llm?.costUsd).toBeCloseTo(0.000129, 9);
    expect(tts?.costUsd).toBeCloseTo(0.00186, 9);
    expect(cost.totalUsd).toBeCloseTo(0.002229, 9);
    expect(cost.callDurationMs).toBe(5750);
    expect(cost.usdPerMinute).toBeCloseTo(0.02325913043478261, 9);
  });

  it("gives an unknown cost for a null price and for a missing price entry", () => {
    const nullPriceTable = makeTable([
      { ...STT_ENTRY, price: null, checkedOn: null },
      LLM_ENTRY,
      TTS_ENTRY,
    ]);
    const sttRow = row(
      { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" },
      { sttAudioMs: 1000 },
    );
    const ttsRow = row(
      { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" },
      { ttsChars: 10 },
    );

    const notConfirmed = computeCallCost([sttRow, ttsRow], nullPriceTable, 60_000);
    expect(notConfirmed.lines).toHaveLength(2);
    expect(notConfirmed.lines[0]?.stage).toBe("stt");
    expect(notConfirmed.lines[0]?.costUsd).toBeNull();
    expect(notConfirmed.lines[0]?.unknownReason).toBe("price_not_confirmed");
    expect(notConfirmed.lines[0]?.price).not.toBeNull();
    expect(notConfirmed.lines[1]?.costUsd).toBeCloseTo(0.0003, 9);
    expect(notConfirmed.lines[1]?.unknownReason).toBeNull();
    expect(notConfirmed.totalUsd).toBeNull();
    expect(notConfirmed.usdPerMinute).toBeNull();
    expect(notConfirmed.callDurationMs).toBe(60_000);

    const missingRow = row(
      { turnId: 1, stage: "stt", adapter: "other-stt", model: "" },
      { sttAudioMs: 1000 },
    );
    const noEntry = computeCallCost([missingRow, ttsRow], TEST_TABLE, 60_000);
    expect(noEntry.lines[0]?.adapter).toBe("other-stt");
    expect(noEntry.lines[0]?.price).toBeNull();
    expect(noEntry.lines[0]?.costUsd).toBeNull();
    expect(noEntry.lines[0]?.unknownReason).toBe("no_price_entry");
    expect(noEntry.totalUsd).toBeNull();
    expect(noEntry.usdPerMinute).toBeNull();

    // An llm entry with a null input price is not confirmed.
    const nullLlmTable = makeTable([{ ...LLM_ENTRY, inputPrice: null }]);
    const llmRow = row(
      { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" },
      { llmPromptTokens: 5, llmCompletionTokens: 5, llmRequests: 1 },
    );
    const llmCost = computeCallCost([llmRow], nullLlmTable, 60_000);
    expect(llmCost.lines[0]?.costUsd).toBeNull();
    expect(llmCost.lines[0]?.unknownReason).toBe("price_not_confirmed");
    expect(llmCost.totalUsd).toBeNull();
    expect(llmCost.usdPerMinute).toBeNull();

    // An llm row of a model with no entry has no price entry.
    const otherModel = computeCallCost(
      [row({ turnId: 1, stage: "llm", adapter: "fake-llm", model: "other-model" }, { llmRequests: 1 })],
      TEST_TABLE,
      60_000,
    );
    expect(otherModel.lines[0]?.unknownReason).toBe("no_price_entry");
    expect(otherModel.totalUsd).toBeNull();
  });

  it("uses the hour unit for STT", () => {
    const hourTable = makeTable([
      { ...STT_ENTRY, adapter: "fake-whisper", unit: "usd_per_audio_hour", price: 0.04 },
    ]);
    const cost = computeCallCost(
      [row({ turnId: 1, stage: "stt", adapter: "fake-whisper", model: "" }, { sttAudioMs: 3_600_000 })],
      hourTable,
      3_600_000,
    );
    expect(cost.lines).toHaveLength(1);
    expect(cost.lines[0]?.costUsd).toBeCloseTo(0.04, 9);
    expect(cost.totalUsd).toBeCloseTo(0.04, 9);
    // 0.04 USD in 60 minutes.
    expect(cost.usdPerMinute).toBeCloseTo(0.04 / 60, 9);
  });

  it("gives a total of 0 and no cost for each minute for no rows and no call duration", () => {
    const cost = computeCallCost([], TEST_TABLE, null);
    expect(cost.lines).toEqual([]);
    expect(cost.totalUsd).toBe(0);
    expect(cost.callDurationMs).toBeNull();
    expect(cost.usdPerMinute).toBeNull();
  });

  it("gives no cost for each minute for a call duration of 0", () => {
    const cost = computeCallCost(
      [row({ turnId: 1, stage: "tts", adapter: "fake-tts", model: "" }, { ttsChars: 10 })],
      TEST_TABLE,
      0,
    );
    expect(cost.totalUsd).toBeCloseTo(0.0003, 9);
    expect(cost.callDurationMs).toBe(0);
    expect(cost.usdPerMinute).toBeNull();
  });
});

describe("findPriceEntry", () => {
  it("matches the model only for the llm stage", () => {
    expect(
      findPriceEntry(TEST_TABLE, { stage: "stt", adapter: "fake-stt", model: "any" })?.adapter,
    ).toBe("fake-stt");
    expect(
      findPriceEntry(TEST_TABLE, { stage: "tts", adapter: "fake-tts", model: "" })?.adapter,
    ).toBe("fake-tts");
    expect(
      findPriceEntry(TEST_TABLE, { stage: "llm", adapter: "fake-llm", model: "fake-qwen" })?.model,
    ).toBe("fake-qwen");
    expect(
      findPriceEntry(TEST_TABLE, { stage: "llm", adapter: "fake-llm", model: "other" }),
    ).toBeNull();
    expect(
      findPriceEntry(TEST_TABLE, { stage: "stt", adapter: "fake-tts", model: "" }),
    ).toBeNull();
  });
});
