import { describe, expect, it } from "vitest";
import { UsageAccumulator } from "./accumulator.js";
import { ZERO_USAGE_COUNTERS, type TurnUsageRow } from "./types.js";

// Locked verifier test (run 20261223-2357-cost, subtask S3). Do not edit.

describe("UsageAccumulator", () => {
  it("adds deltas by key, sorts the rows, and removes the rows that takeTurn and takeAll give", () => {
    const acc = new UsageAccumulator();
    expect(acc.rows()).toEqual([]);

    acc.add({ turnId: 2, stage: "tts", adapter: "fake-tts", model: "", ttsChars: 7 });
    acc.add({ turnId: 1, stage: "stt", adapter: "fake-stt", model: "", sttAudioMs: 20 });
    acc.add({ turnId: 1, stage: "stt", adapter: "fake-stt", model: "", sttAudioMs: 20 });
    acc.add({
      turnId: 1,
      stage: "llm",
      adapter: "fake-llm",
      model: "fake-qwen",
      llmPromptTokens: 20,
      llmCompletionTokens: 10,
    });
    acc.add({
      turnId: 1,
      stage: "llm",
      adapter: "fake-llm",
      model: "fake-qwen",
      llmRequests: 1,
      llmRequestsWithoutUsage: 0,
    });

    const stt1: TurnUsageRow = {
      turnId: 1,
      stage: "stt",
      adapter: "fake-stt",
      model: "",
      ...ZERO_USAGE_COUNTERS,
      sttAudioMs: 40,
    };
    const llm1: TurnUsageRow = {
      turnId: 1,
      stage: "llm",
      adapter: "fake-llm",
      model: "fake-qwen",
      ...ZERO_USAGE_COUNTERS,
      llmPromptTokens: 20,
      llmCompletionTokens: 10,
      llmRequests: 1,
    };
    const tts2: TurnUsageRow = {
      turnId: 2,
      stage: "tts",
      adapter: "fake-tts",
      model: "",
      ...ZERO_USAGE_COUNTERS,
      ttsChars: 7,
    };

    // Two deltas with the same key and sttAudioMs 20 give one row with sttAudioMs 40.
    expect(acc.rows()).toEqual([stt1, llm1, tts2]);

    // rows() gives a copy and removes nothing.
    const copy = acc.rows();
    copy.pop();
    expect(acc.rows()).toEqual([stt1, llm1, tts2]);

    expect(acc.takeTurn(1)).toEqual([stt1, llm1]);
    expect(acc.rows().filter((r) => r.turnId === 1)).toEqual([]);
    expect(acc.rows()).toEqual([tts2]);
    expect(acc.takeTurn(1)).toEqual([]);

    acc.add({ turnId: 3, stage: "stt", adapter: "fake-stt", model: "", sttAudioMs: 20 });
    expect(acc.takeAll()).toEqual([
      tts2,
      { turnId: 3, stage: "stt", adapter: "fake-stt", model: "", ...ZERO_USAGE_COUNTERS, sttAudioMs: 20 },
    ]);
    expect(acc.rows()).toEqual([]);
    expect(acc.takeAll()).toEqual([]);
  });

  it("makes a new row after takeTurn for a later delta of the same key", () => {
    const acc = new UsageAccumulator();
    acc.add({ turnId: 1, stage: "stt", adapter: "fake-stt", model: "", sttAudioMs: 100 });
    expect(acc.takeTurn(1)).toHaveLength(1);
    acc.add({ turnId: 1, stage: "stt", adapter: "fake-stt", model: "", sttAudioMs: 40 });
    expect(acc.rows()).toEqual([
      { turnId: 1, stage: "stt", adapter: "fake-stt", model: "", ...ZERO_USAGE_COUNTERS, sttAudioMs: 40 },
    ]);
  });
});
