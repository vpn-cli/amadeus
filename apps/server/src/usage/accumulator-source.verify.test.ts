import { describe, expect, it } from "vitest";
import { UsageAccumulator } from "./accumulator.js";
import {
  ZERO_USAGE_COUNTERS,
  type TurnUsageRow,
  type UsageCounters,
  type UsageDelta,
  type UsageKey,
  type UsageSource,
  type UsageSourceMarks,
} from "./types.js";

// Locked verifier test (run 20261224-1535-usage, subtask S2). Do not edit.

const STT_KEY: UsageKey = { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" };
const TTS_KEY: UsageKey = { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" };
const LLM_KEY: UsageKey = { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" };

function row(
  key: UsageKey,
  counters: Partial<UsageCounters>,
  marks: UsageSourceMarks = {},
): TurnUsageRow {
  return { ...key, ...ZERO_USAGE_COUNTERS, ...counters, ...marks };
}

describe("UsageAccumulator source marks", () => {
  it("exports the 2 source values", () => {
    const sources: readonly UsageSource[] = ["adapter", "pipeline"];
    expect(sources).toHaveLength(2);
  });

  it("a delta with no mark gives a row with exactly the 10 fields of today", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...STT_KEY, sttAudioMs: 1100 });
    const rows = acc.rows();
    expect(rows).toStrictEqual([row(STT_KEY, { sttAudioMs: 1100 })]);
    expect(Object.keys(rows[0] ?? {})).toHaveLength(10);
    expect(rows[0]).not.toHaveProperty("sttSource");
    expect(rows[0]).not.toHaveProperty("ttsSource");
  });

  it("keeps the sttSource mark, adds the counters, and a later delta with no mark does not remove it", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...STT_KEY, sttAudioMs: 1100 });
    const marked: UsageDelta = { ...STT_KEY, sttAudioMs: -100, sttSource: "adapter" };
    acc.add(marked);
    expect(acc.rows()).toStrictEqual([row(STT_KEY, { sttAudioMs: 1000 }, { sttSource: "adapter" })]);

    acc.add({ ...STT_KEY, sttAudioMs: 5 });
    const expected = [row(STT_KEY, { sttAudioMs: 1005 }, { sttSource: "adapter" })];
    expect(acc.rows()).toStrictEqual(expected);
    expect(Object.keys(acc.rows()[0] ?? {})).toHaveLength(11);
    expect(acc.rows()[0]).not.toHaveProperty("ttsSource");

    expect(acc.takeTurn(1)).toStrictEqual(expected);
    expect(acc.rows()).toStrictEqual([]);
  });

  it("keeps the ttsSource mark in the same way, and takeAll gives it", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...TTS_KEY, ttsChars: 31 });
    acc.add({ ...TTS_KEY, ttsChars: 2, ttsSource: "adapter" });
    acc.add({ ...TTS_KEY, ttsChars: 7 });
    acc.add({ ...LLM_KEY, llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 });

    const expected = [
      row(LLM_KEY, { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      row(TTS_KEY, { ttsChars: 40 }, { ttsSource: "adapter" }),
    ];
    expect(acc.rows()).toStrictEqual(expected);
    expect(acc.rows()[1]).not.toHaveProperty("sttSource");
    expect(acc.takeAll()).toStrictEqual(expected);
    expect(acc.rows()).toStrictEqual([]);
  });

  it("a mark of one turn does not go to the row of a different turn", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...STT_KEY, sttAudioMs: 300, sttSource: "adapter" });
    acc.add({ ...STT_KEY, turnId: 2, sttAudioMs: 1300 });
    expect(acc.takeTurn(2)).toStrictEqual([row({ ...STT_KEY, turnId: 2 }, { sttAudioMs: 1300 })]);
    expect(acc.takeTurn(1)).toStrictEqual([row(STT_KEY, { sttAudioMs: 300 }, { sttSource: "adapter" })]);
  });
});
