// Locked test of run 20261226-0636-keyless, subtask S3: the tone TTS adapter of the keyless demo.
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../runtime/clock.js";
import { VirtualTimerScheduler } from "../../runtime/timers.js";
import type { TtsAudioChunk, TtsSession, TtsSessionConfig, TtsTurn } from "../types.js";
import { DEMO_TTS_NAME, DemoTtsAdapter, demoTtsAudioBytes } from "./demo-tts.js";
import { makeTonePcm24k } from "./fake-tts.js";

const CFG: TtsSessionConfig = { sampleRate: 24000, channels: 1, encoding: "linear16" };
const S1 = "Hello.";
const S2 = "I can check the status of an order.";

function makeScheduler(): VirtualTimerScheduler {
  return new VirtualTimerScheduler(new VirtualClock());
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function openSession(
  scheduler: VirtualTimerScheduler,
  options: { readonly msPerChar?: number; readonly firstAudioLatencyMs?: number; readonly chunkBytes?: number } = {},
): Promise<TtsSession> {
  const adapter = new DemoTtsAdapter({
    scheduler,
    msPerChar: options.msPerChar ?? 10,
    ...(options.firstAudioLatencyMs !== undefined
      ? { firstAudioLatencyMs: options.firstAudioLatencyMs }
      : {}),
    ...(options.chunkBytes !== undefined ? { chunkBytes: options.chunkBytes } : {}),
  });
  return await adapter.open(CFG);
}

/** Reads the audio of a turn to its end. */
async function drain(turn: TtsTurn): Promise<TtsAudioChunk[]> {
  const out: TtsAudioChunk[] = [];
  for await (const chunk of turn.audio) {
    out.push(chunk);
  }
  return out;
}

function audioBytes(chunks: readonly TtsAudioChunk[]): number {
  return chunks.reduce((sum, c) => sum + (c.type === "audio" ? (c.pcm24k?.byteLength ?? 0) : 0), 0);
}

function concatAudio(chunks: readonly TtsAudioChunk[]): Uint8Array {
  const out = new Uint8Array(audioBytes(chunks));
  let offset = 0;
  for (const c of chunks) {
    if (c.type === "audio" && c.pcm24k) {
      out.set(c.pcm24k, offset);
      offset += c.pcm24k.byteLength;
    }
  }
  return out;
}

describe("demoTtsAudioBytes", () => {
  it("gives 48 bytes for each ms of chars x msPerChar, even, with a minimum of 2", () => {
    expect(demoTtsAudioBytes(73, 10)).toBe(35040);
    expect(demoTtsAudioBytes(98, 65)).toBe(305760);
    expect(demoTtsAudioBytes(41, 10)).toBe(19680);
    expect(demoTtsAudioBytes(0, 65)).toBe(2);
    expect(demoTtsAudioBytes(1, 0.1)).toBe(4);
  });
});

describe("DemoTtsAdapter", () => {
  it("has the name demo-tts and the capabilities of a streaming TTS", async () => {
    const scheduler = makeScheduler();
    const adapter = new DemoTtsAdapter({ scheduler, msPerChar: 65 });
    expect(DEMO_TTS_NAME).toBe("demo-tts");
    expect(adapter.name).toBe("demo-tts");
    expect(adapter.capabilities).toEqual({ streamingInput: true, supportsClear: true });
    const session = await adapter.open(CFG);
    expect(() => session.ping?.()).not.toThrow();
    await session.close();
  });

  it("gives the tone audio of the pushed text after the latency, then one flushed chunk", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler);
    const turn = session.startTurn(1, new AbortController().signal);
    turn.push(S1);
    turn.push(S2);
    turn.end();
    const iterator = turn.audio[Symbol.asyncIterator]();
    const first = iterator.next();
    let settled = false;
    void first.then(() => {
      settled = true;
    });
    scheduler.advanceBy(19);
    await settle();
    expect(settled).toBe(false);
    scheduler.advanceBy(1);
    const chunks: TtsAudioChunk[] = [];
    let result = await first;
    while (!result.done) {
      chunks.push(result.value);
      result = await iterator.next();
    }
    const audio = chunks.filter((c) => c.type === "audio");
    const flushed = chunks.filter((c) => c.type === "flushed");
    expect(audioBytes(audio)).toBe(19680);
    expect(audio.length).toBeGreaterThanOrEqual(2);
    for (const c of audio) {
      expect(c.pcm24k).toBeInstanceOf(Uint8Array);
      expect(c.pcm24k!.byteLength).toBeLessThanOrEqual(4800);
      expect(c.pcm24k!.byteLength % 2).toBe(0);
    }
    expect(flushed).toStrictEqual([{ type: "flushed", flushedChars: 41 }]);
    expect(chunks.at(-1)).toStrictEqual({ type: "flushed", flushedChars: 41 });
    expect(chunks.slice(0, -1).every((c) => c.type === "audio")).toBe(true);
    expect(concatAudio(audio)).toEqual(makeTonePcm24k(19680));
    expect(scheduler.liveCount).toBe(0);
    await session.close();
  });

  it("gives 2 times the audio for 2 times the characters", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler);
    const short = session.startTurn(1, new AbortController().signal);
    short.push(S1);
    short.push(S2);
    short.end();
    const long = session.startTurn(2, new AbortController().signal);
    long.push(S1);
    long.push(S2);
    long.push(S1);
    long.push(S2);
    long.end();
    scheduler.advanceBy(20);
    const shortChunks = await drain(short);
    const longChunks = await drain(long);
    expect(audioBytes(shortChunks)).toBe(19680);
    expect(audioBytes(longChunks)).toBe(39360);
    expect(audioBytes(longChunks)).toBe(2 * audioBytes(shortChunks));
    expect(longChunks.at(-1)).toStrictEqual({ type: "flushed", flushedChars: 82 });
    await session.close();
  });

  it("gives audio with samples that are not 0", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler, { msPerChar: 65 });
    const turn = session.startTurn(1, new AbortController().signal);
    turn.push(S2);
    turn.end();
    scheduler.advanceBy(20);
    const pcm = concatAudio(await drain(turn));
    expect(pcm.byteLength).toBe(demoTtsAudioBytes(S2.length, 65));
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let nonZero = 0;
    for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
      if (view.getInt16(i, true) !== 0) nonZero += 1;
    }
    expect(nonZero).toBeGreaterThan(0);
    await session.close();
  });

  it("uses the options firstAudioLatencyMs and chunkBytes, and makes chunkBytes even", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler, { firstAudioLatencyMs: 50, chunkBytes: 1001 });
    const turn = session.startTurn(1, new AbortController().signal);
    turn.push(S1);
    turn.push(S2);
    turn.end();
    scheduler.advanceBy(49);
    expect(scheduler.liveCount).toBe(1);
    scheduler.advanceBy(1);
    const chunks = await drain(turn);
    const audio = chunks.filter((c) => c.type === "audio");
    expect(audioBytes(audio)).toBe(19680);
    for (const c of audio) {
      expect(c.pcm24k!.byteLength).toBeLessThanOrEqual(1000);
      expect(c.pcm24k!.byteLength % 2).toBe(0);
    }
    expect(audio[0]!.pcm24k!.byteLength).toBe(1000);

    const tiny = await openSession(scheduler, { chunkBytes: 1 });
    const turn2 = tiny.startTurn(2, new AbortController().signal);
    turn2.push("ab");
    turn2.end();
    scheduler.advanceBy(20);
    const audio2 = (await drain(turn2)).filter((c) => c.type === "audio");
    expect(audioBytes(audio2)).toBe(demoTtsAudioBytes(2, 10));
    for (const c of audio2) {
      expect(c.pcm24k!.byteLength).toBe(2);
    }
    await session.close();
    await tiny.close();
  });

  it("ignores a push after end() and a second end()", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler);
    const turn = session.startTurn(1, new AbortController().signal);
    turn.push("abc");
    turn.end();
    turn.push("more text");
    turn.end();
    expect(scheduler.liveCount).toBe(1);
    scheduler.advanceBy(20);
    const chunks = await drain(turn);
    expect(audioBytes(chunks)).toBe(demoTtsAudioBytes(3, 10));
    expect(chunks.at(-1)).toStrictEqual({ type: "flushed", flushedChars: 3 });
    expect(scheduler.liveCount).toBe(0);
    await session.close();
  });

  it("stops promptly with 0 chunks when the signal is aborted before the latency is complete", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler);
    const ac = new AbortController();
    const turn = session.startTurn(1, ac.signal);
    turn.push(S1);
    turn.push(S2);
    turn.end();
    const iterator = turn.audio[Symbol.asyncIterator]();
    const next = iterator.next();
    scheduler.advanceBy(10);
    ac.abort();
    // No advance of the clock after the abort: the turn must stop on the abort alone.
    await expect(next).resolves.toMatchObject({ done: true });
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(1_000);
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    await session.close();
  });

  it("gives no further chunk after an abort, also no chunk that the consumer did not read yet", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler);
    const ac = new AbortController();
    const turn = session.startTurn(1, ac.signal);
    turn.push(S1);
    turn.push(S2);
    turn.end();
    scheduler.advanceBy(20);
    const iterator = turn.audio[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ type: "audio" });
    ac.abort();
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    expect(scheduler.liveCount).toBe(0);
    await session.close();
  });

  it("gives 0 chunks for a signal that is aborted before startTurn", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler);
    const ac = new AbortController();
    ac.abort();
    const turn = session.startTurn(1, ac.signal);
    turn.push(S2);
    turn.end();
    scheduler.advanceBy(1_000);
    expect(await drain(turn)).toEqual([]);
    expect(scheduler.liveCount).toBe(0);
    await session.close();
  });

  it("ends an open turn on close() of the session, and a second close() is safe", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler);
    const turn = session.startTurn(1, new AbortController().signal);
    turn.push(S2);
    turn.end();
    const iterator = turn.audio[Symbol.asyncIterator]();
    const next = iterator.next();
    expect(scheduler.liveCount).toBe(1);
    await session.close();
    await expect(next).resolves.toMatchObject({ done: true });
    expect(scheduler.liveCount).toBe(0);
    await expect(session.close()).resolves.toBeUndefined();
  });

  it("gives audio for a new turn of the same session after an aborted turn", async () => {
    const scheduler = makeScheduler();
    const session = await openSession(scheduler);
    const ac = new AbortController();
    const aborted = session.startTurn(1, ac.signal);
    aborted.push(S2);
    aborted.end();
    ac.abort();
    expect(await drain(aborted)).toEqual([]);
    const next = session.startTurn(2, new AbortController().signal);
    next.push(S1);
    next.end();
    scheduler.advanceBy(20);
    const chunks = await drain(next);
    expect(audioBytes(chunks)).toBe(demoTtsAudioBytes(S1.length, 10));
    await session.close();
  });
});
