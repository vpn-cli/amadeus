import { describe, expect, it } from "vitest";
import { UsageAccumulator } from "./accumulator.js";
import { ZERO_USAGE_COUNTERS, type UsageKey } from "./types.js";

const STT_KEY: UsageKey = { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" };
const TTS_KEY: UsageKey = { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" };

describe("UsageAccumulator: STT source mark", () => {
  it("a delta with no mark gives a row with exactly 10 own keys", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...STT_KEY, sttAudioMs: 1100 });
    const [row] = acc.rows();
    expect(row).toStrictEqual({ ...STT_KEY, ...ZERO_USAGE_COUNTERS, sttAudioMs: 1100 });
    expect(Object.keys(row ?? {})).toHaveLength(10);
  });

  it("a delta with sttSource adapter adds the counter and sets the mark", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...STT_KEY, sttAudioMs: 1100 });
    acc.add({ ...STT_KEY, sttAudioMs: -100, sttSource: "adapter" });
    const [row] = acc.rows();
    expect(row?.sttAudioMs).toBe(1000);
    expect(row?.sttSource).toBe("adapter");
    expect(row).not.toHaveProperty("ttsSource");
  });

  it("a later delta with no mark adds the counter and the mark stays", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...STT_KEY, sttAudioMs: 1100 });
    acc.add({ ...STT_KEY, sttAudioMs: -100, sttSource: "adapter" });
    acc.add({ ...STT_KEY, sttAudioMs: 5 });
    expect(acc.rows()).toStrictEqual([
      { ...STT_KEY, ...ZERO_USAGE_COUNTERS, sttAudioMs: 1005, sttSource: "adapter" },
    ]);
  });

  it("takeTurn(1) gives the mark", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...STT_KEY, sttAudioMs: 1100 });
    acc.add({ ...STT_KEY, sttAudioMs: -100, sttSource: "adapter" });
    acc.add({ ...STT_KEY, sttAudioMs: 5 });
    expect(acc.takeTurn(1)).toStrictEqual([
      { ...STT_KEY, ...ZERO_USAGE_COUNTERS, sttAudioMs: 1005, sttSource: "adapter" },
    ]);
    expect(acc.rows()).toStrictEqual([]);
  });

  it("takeAll() gives the mark", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...STT_KEY, sttAudioMs: 1100 });
    acc.add({ ...STT_KEY, sttAudioMs: -100, sttSource: "adapter" });
    acc.add({ ...STT_KEY, sttAudioMs: 5 });
    expect(acc.takeAll()).toStrictEqual([
      { ...STT_KEY, ...ZERO_USAGE_COUNTERS, sttAudioMs: 1005, sttSource: "adapter" },
    ]);
    expect(acc.rows()).toStrictEqual([]);
  });
});

describe("UsageAccumulator: TTS source mark", () => {
  it("a delta with no mark gives a row with exactly 10 own keys", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...TTS_KEY, ttsChars: 1100 });
    const [row] = acc.rows();
    expect(row).toStrictEqual({ ...TTS_KEY, ...ZERO_USAGE_COUNTERS, ttsChars: 1100 });
    expect(Object.keys(row ?? {})).toHaveLength(10);
  });

  it("a delta with ttsSource adapter adds the counter and sets the mark", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...TTS_KEY, ttsChars: 1100 });
    acc.add({ ...TTS_KEY, ttsChars: -100, ttsSource: "adapter" });
    const [row] = acc.rows();
    expect(row?.ttsChars).toBe(1000);
    expect(row?.ttsSource).toBe("adapter");
    expect(row).not.toHaveProperty("sttSource");
  });

  it("a later delta with no mark adds the counter and the mark stays", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...TTS_KEY, ttsChars: 1100 });
    acc.add({ ...TTS_KEY, ttsChars: -100, ttsSource: "adapter" });
    acc.add({ ...TTS_KEY, ttsChars: 5 });
    expect(acc.rows()).toStrictEqual([
      { ...TTS_KEY, ...ZERO_USAGE_COUNTERS, ttsChars: 1005, ttsSource: "adapter" },
    ]);
  });

  it("takeTurn(1) gives the mark", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...TTS_KEY, ttsChars: 1100 });
    acc.add({ ...TTS_KEY, ttsChars: -100, ttsSource: "adapter" });
    acc.add({ ...TTS_KEY, ttsChars: 5 });
    expect(acc.takeTurn(1)).toStrictEqual([
      { ...TTS_KEY, ...ZERO_USAGE_COUNTERS, ttsChars: 1005, ttsSource: "adapter" },
    ]);
  });

  it("takeAll() gives the mark", () => {
    const acc = new UsageAccumulator();
    acc.add({ ...TTS_KEY, ttsChars: 1100 });
    acc.add({ ...TTS_KEY, ttsChars: -100, ttsSource: "adapter" });
    acc.add({ ...TTS_KEY, ttsChars: 5 });
    expect(acc.takeAll()).toStrictEqual([
      { ...TTS_KEY, ...ZERO_USAGE_COUNTERS, ttsChars: 1005, ttsSource: "adapter" },
    ]);
  });
});
