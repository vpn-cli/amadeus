import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../runtime/clock.js";
import { VirtualTimerScheduler } from "../../runtime/timers.js";
import { AdapterError, type SttEvent, type TtsAudioChunk } from "../types.js";
import { FakeSttAdapter, type ScriptedSttTurn } from "./fake-stt.js";
import { FakeTtsAdapter, type ScriptedTtsTurn } from "./fake-tts.js";

// Locked verifier test (run 20261224-1535-usage, subtask S5). Do not edit.

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

/** Runs one STT turn with a latency of 40 ms and gives the events. */
async function sttEvents(script: ScriptedSttTurn): Promise<{
  readonly before: number;
  readonly events: SttEvent[];
}> {
  const scheduler = new VirtualTimerScheduler(new VirtualClock());
  const adapter = new FakeSttAdapter({ scheduler, turns: [script] });
  const session = await adapter.open({ sampleRate: 16000, channels: 1, encoding: "linear16" });
  const events: SttEvent[] = [];
  const reader = (async () => {
    for await (const ev of session.events) {
      events.push(ev);
    }
  })();
  session.startTurn(1);
  session.push(new Uint8Array(640));
  await session.finalize(1);
  scheduler.advanceBy(39);
  await flushMicrotasks();
  const before = events.length;
  scheduler.advanceBy(1);
  await flushMicrotasks();
  await session.close();
  await reader;
  return { before, events };
}

/** Runs one TtsTurn with the text "Hello world." (12 characters) and gives the chunks. */
async function ttsChunks(script: ScriptedTtsTurn): Promise<TtsAudioChunk[]> {
  const scheduler = new VirtualTimerScheduler(new VirtualClock());
  const adapter = new FakeTtsAdapter({ scheduler, turns: [script] });
  const session = await adapter.open({ sampleRate: 24000, channels: 1, encoding: "linear16" });
  const turn = session.startTurn(1, new AbortController().signal);
  turn.push("Hello world.");
  turn.end();
  const chunks: TtsAudioChunk[] = [];
  const reader = (async () => {
    for await (const chunk of turn.audio) {
      chunks.push(chunk);
    }
  })();
  scheduler.advanceBy(100);
  await reader;
  await session.close();
  return chunks;
}

function flushedOf(chunks: readonly TtsAudioChunk[]): TtsAudioChunk[] {
  return chunks.filter((c) => c.type === "flushed");
}

describe("fake adapters: usage only by option", () => {
  it("FakeStt with usageAudioMs sends n final events at the time of the final event", async () => {
    const { before, events } = await sttEvents({
      text: "hello",
      latencyMs: 40,
      usageAudioMs: [300, 700, 10_000],
    });
    expect(before).toBe(0);
    expect(events).toStrictEqual([
      { type: "final", turnId: 1, text: "", fromFinalize: false, usage: { audioMs: 300 } },
      { type: "final", turnId: 1, text: "", fromFinalize: false, usage: { audioMs: 700 } },
      { type: "final", turnId: 1, text: "hello", fromFinalize: true, usage: { audioMs: 10_000 } },
    ]);
  });

  it("FakeStt with one value sends one final event with usage, and keeps fromFinalize of the script", async () => {
    const { events } = await sttEvents({
      text: "hello",
      latencyMs: 40,
      fromFinalize: false,
      usageAudioMs: [1300],
    });
    expect(events).toStrictEqual([
      { type: "final", turnId: 1, text: "hello", fromFinalize: false, usage: { audioMs: 1300 } },
    ]);
  });

  it("FakeStt with no option or an empty list sends the final event of today with no usage", async () => {
    for (const script of [
      { text: "hello", latencyMs: 40 },
      { text: "hello", latencyMs: 40, usageAudioMs: [] },
    ] satisfies ScriptedSttTurn[]) {
      const { events } = await sttEvents(script);
      expect(events).toStrictEqual([
        { type: "final", turnId: 1, text: "hello", fromFinalize: true },
      ]);
      expect(events[0]).not.toHaveProperty("usage");
    }
  });

  it("FakeStt with an error script sends no usage", async () => {
    const error = new AdapterError({
      stage: "stt",
      code: "stt_error",
      message: "bad stream",
      retryable: true,
    });
    const { events } = await sttEvents({ text: "", latencyMs: 40, error, usageAudioMs: [5] });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error" });
    expect(events[0]).not.toHaveProperty("usage");
  });

  it("FakeTts with usageChars sends n flushed chunks after the audio chunks", async () => {
    const chunks = await ttsChunks({ usageChars: [5, 12, 40] });
    const firstFlushed = chunks.findIndex((c) => c.type === "flushed");
    expect(firstFlushed).toBeGreaterThan(0);
    expect(chunks.slice(0, firstFlushed).every((c) => c.type === "audio")).toBe(true);
    expect(chunks.slice(0, firstFlushed).some((c) => "usage" in c)).toBe(false);
    expect(chunks.slice(firstFlushed)).toStrictEqual([
      { type: "flushed", flushedChars: 12, usage: { chars: 5 } },
      { type: "flushed", flushedChars: 12, usage: { chars: 12 } },
      { type: "flushed", flushedChars: 12, usage: { chars: 40 } },
    ]);
  });

  it("FakeTts with no option or an empty list sends one flushed chunk with no usage", async () => {
    for (const script of [{}, { usageChars: [] }] satisfies ScriptedTtsTurn[]) {
      const flushed = flushedOf(await ttsChunks(script));
      expect(flushed).toStrictEqual([{ type: "flushed", flushedChars: 12 }]);
      expect(flushed[0]).not.toHaveProperty("usage");
    }
  });

  it("FakeTts with omitFlushed sends no flushed chunk, also with usageChars", async () => {
    const chunks = await ttsChunks({ omitFlushed: true, usageChars: [5] });
    expect(chunks.length).toBeGreaterThan(0);
    expect(flushedOf(chunks)).toStrictEqual([]);
  });
});
