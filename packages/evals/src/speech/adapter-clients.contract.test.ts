// Locked contract test of run 20261224-0232-speech, subtask S1. The verifier wrote it before the code.
// Do not change this file. It tests the rules S-1 to S-13 and T-1 to T-9 of the plan.
import { FakeSttAdapter } from "@amadeus/server/src/adapters/fakes/fake-stt.js";
import { FakeTtsAdapter, makeTonePcm24k } from "@amadeus/server/src/adapters/fakes/fake-tts.js";
import {
  type AdapterScheduler,
  AdapterError,
  type SttAdapter,
  type SttEvent,
  type SttSession,
  type TtsAdapter,
  type TtsAudioChunk,
  type TtsSession,
  type TtsTurn,
} from "@amadeus/server/src/adapters/types.js";
import { VirtualClock } from "@amadeus/server/src/runtime/clock.js";
import { VirtualTimerScheduler } from "@amadeus/server/src/runtime/timers.js";
import { describe, expect, it } from "vitest";
import { SttClipTranscriber, TtsTextSynthesizer } from "./adapter-clients.js";

type SttConfig = Parameters<SttAdapter["open"]>[0];
type TtsConfig = Parameters<TtsAdapter["open"]>[0];
type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/** One macrotask wait: all microtasks run before it ends. */
const macrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function virtualTime(): { clock: VirtualClock; scheduler: VirtualTimerScheduler } {
  const clock = new VirtualClock();
  return { clock, scheduler: new VirtualTimerScheduler(clock) };
}

/** Attaches the handlers at once, so that a rejection is never unhandled. */
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value): Settled<T> => ({ ok: true, value }),
    (error: unknown): Settled<T> => ({ ok: false, error }),
  );
}

function errorOf<T>(result: Settled<T>): { name: string; message: string } {
  if (result.ok) {
    throw new Error(`The call resolved with ${JSON.stringify(result.value)}, but a rejection was expected.`);
  }
  const error = result.error as { name?: unknown; message?: unknown };
  return { name: String(error.name), message: String(error.message) };
}

/** Advances the virtual time in steps, with a macrotask wait after each step. */
async function drive(scheduler: VirtualTimerScheduler, steps: number, stepMs: number): Promise<void> {
  for (let step = 0; step < steps; step += 1) {
    scheduler.advanceBy(stepMs);
    await macrotask();
  }
}

/** Samples that use the full int16 range, with negative values. */
function ramp(length: number): Int16Array {
  const samples = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    samples[i] = ((i * 997) % 65536) - 32768;
  }
  return samples;
}

function pcm16le(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

function int16FromPcm16le(bytes: Uint8Array): Int16Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Int16Array(Math.floor(bytes.byteLength / 2));
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getInt16(i * 2, true);
  }
  return samples;
}

/** An STT session that keeps a log of the calls and each frame object. `finalize` gives one final event at once. */
class RecordingSttSession implements SttSession {
  readonly log: string[] = [];
  readonly frames: Uint8Array[] = [];
  closed = false;
  readonly #queue: SttEvent[] = [];
  readonly #waiters: ((result: IteratorResult<SttEvent>) => void)[] = [];
  readonly events: AsyncIterable<SttEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<SttEvent>> => {
        const event = this.#queue.shift();
        if (event !== undefined) {
          return Promise.resolve({ value: event, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
    }),
  };

  startTurn(turnId: number): void {
    this.log.push(`startTurn ${turnId}`);
  }

  push(frame: Uint8Array): void {
    this.log.push(`push ${frame.byteLength}`);
    this.frames.push(frame);
  }

  async finalize(turnId: number): Promise<void> {
    this.log.push(`finalize ${turnId}`);
    this.#emit({ type: "final", turnId, text: `text ${turnId}`, fromFinalize: true });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  #emit(event: SttEvent): void {
    const waiter = this.#waiters.shift();
    if (waiter === undefined) {
      this.#queue.push(event);
    } else {
      waiter({ value: event, done: false });
    }
  }
}

class RecordingSttAdapter implements SttAdapter {
  readonly name = "recording-stt";
  readonly capabilities = { streaming: true, partials: false };
  readonly configs: SttConfig[] = [];
  readonly sessions: RecordingSttSession[] = [];

  async open(cfg: SttConfig): Promise<SttSession> {
    this.configs.push(cfg);
    const session = new RecordingSttSession();
    this.sessions.push(session);
    return session;
  }
}

/** A TTS adapter whose turn gives only a `flushed` chunk ("no-audio"), or a stream that ends only on abort ("never-ends"). */
class ScriptedTtsAdapter implements TtsAdapter {
  readonly name = "scripted-tts";
  readonly capabilities = { streamingInput: true, supportsClear: true };
  readonly #mode: "no-audio" | "never-ends";
  opens = 0;

  constructor(mode: "no-audio" | "never-ends") {
    this.#mode = mode;
  }

  async open(cfg: TtsConfig): Promise<TtsSession> {
    void cfg;
    this.opens += 1;
    const mode = this.#mode;
    return {
      startTurn: (turnId: number, signal: AbortSignal): TtsTurn => {
        void turnId;
        let sent = false;
        const flushed: TtsAudioChunk = { type: "flushed", flushedChars: 4 };
        return {
          push: () => {},
          end: () => {},
          audio: {
            [Symbol.asyncIterator]: () => ({
              next: (): Promise<IteratorResult<TtsAudioChunk>> => {
                if (mode === "no-audio") {
                  if (!sent) {
                    sent = true;
                    return Promise.resolve({ value: flushed, done: false });
                  }
                  return Promise.resolve({ value: undefined, done: true });
                }
                return new Promise((resolve) => {
                  if (signal.aborted) {
                    resolve({ value: undefined, done: true });
                    return;
                  }
                  signal.addEventListener("abort", () => resolve({ value: undefined, done: true }), { once: true });
                });
              },
            }),
          },
        };
      },
      close: async () => {},
    };
  }
}

describe("SttClipTranscriber (contract)", () => {
  it("contract: opens no session before the first call and one session for 2 calls", async () => {
    const { clock, scheduler } = virtualTime();
    const sttFake = new FakeSttAdapter({ scheduler, turns: [{ text: "one" }, { text: "two" }] });
    const ttsFake = new FakeTtsAdapter({ scheduler });
    const transcriber = new SttClipTranscriber(sttFake, { clock, scheduler, pace: 0 });
    const synthesizer = new TtsTextSynthesizer(ttsFake, { clock, scheduler });
    expect(transcriber.name).toBe("fake-stt");
    expect(synthesizer.name).toBe("fake-tts");
    expect(sttFake.sessions.length).toBe(0);
    expect(ttsFake.sessions.length).toBe(0);

    const first = settle(transcriber.transcribe(ramp(640), new AbortController().signal));
    await drive(scheduler, 5, 40);
    expect(await first).toEqual({ ok: true, value: "one" });
    const second = settle(transcriber.transcribe(ramp(640), new AbortController().signal));
    await drive(scheduler, 5, 40);
    expect(await second).toEqual({ ok: true, value: "two" });

    expect(sttFake.sessions.length).toBe(1);
    expect(sttFake.sessions[0]?.startedTurnIds).toEqual([1, 2]);
    await transcriber.close();
    await synthesizer.close();
  });

  it("contract: throws RangeError for a pace below 0 or not finite", () => {
    const { clock, scheduler } = virtualTime();
    const sttFake = new FakeSttAdapter({ scheduler });
    expect(() => new SttClipTranscriber(sttFake, { clock, scheduler, pace: -1 })).toThrow(RangeError);
    expect(() => new SttClipTranscriber(sttFake, { clock, scheduler, pace: Number.NaN })).toThrow(RangeError);
    expect(() => new SttClipTranscriber(sttFake, { clock, scheduler, pace: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(sttFake.sessions.length).toBe(0);
  });

  it("contract: sends startTurn, 3 frames of 640 B with zeros at the end, then finalize", async () => {
    const { clock, scheduler } = virtualTime();
    const adapter = new RecordingSttAdapter();
    const transcriber = new SttClipTranscriber(adapter, { clock, scheduler, pace: 0 });
    const samples = ramp(800);

    const result = settle(transcriber.transcribe(samples, new AbortController().signal));
    await macrotask();
    expect(await result).toEqual({ ok: true, value: "text 1" });

    expect(adapter.configs).toEqual([{ sampleRate: 16000, channels: 1, encoding: "linear16" }]);
    const session = adapter.sessions[0];
    expect(session?.log).toEqual(["startTurn 1", "push 640", "push 640", "push 640", "finalize 1"]);
    const joined = new Uint8Array(3 * 640);
    session?.frames.forEach((frame, index) => joined.set(frame, index * 640));
    expect(Array.from(joined.subarray(0, 1600))).toEqual(Array.from(pcm16le(samples)));
    expect(joined.subarray(1600, 1920).every((byte) => byte === 0)).toBe(true);

    await expect(transcriber.transcribe(new Int16Array(0), new AbortController().signal)).rejects.toBeInstanceOf(RangeError);
    await transcriber.close();
  });

  it("contract: joins the final texts of the turn up to the final from finalize", async () => {
    const { clock, scheduler } = virtualTime();
    const sttFake = new FakeSttAdapter({ scheduler, turns: [{ text: "ignored", latencyMs: 60_000 }] });
    const transcriber = new SttClipTranscriber(sttFake, { clock, scheduler, pace: 0 });

    const result = settle(transcriber.transcribe(ramp(640), new AbortController().signal));
    await macrotask();
    const session = sttFake.sessions[0];
    expect(session?.finalizedTurnIds).toEqual([1]);
    session?.injectEvent({ type: "partial", turnId: 1, text: "Check" });
    session?.injectEvent({ type: "final", turnId: 99, text: "other turn", fromFinalize: true });
    session?.injectEvent({ type: "final", turnId: 1, text: " Check order ", fromFinalize: false });
    session?.injectEvent({ type: "final", turnId: 1, text: "1042.", fromFinalize: true });
    await macrotask();
    expect(await result).toEqual({ ok: true, value: "Check order 1042." });
    await transcriber.close();
  });

  it("contract: sends one frame each 20 ms at pace 1", async () => {
    const { clock, scheduler } = virtualTime();
    const sttFake = new FakeSttAdapter({ scheduler });
    const transcriber = new SttClipTranscriber(sttFake, { clock, scheduler, pace: 1 });

    const result = settle(transcriber.transcribe(ramp(1600), new AbortController().signal));
    await macrotask();
    expect(sttFake.sessions[0]?.pushedFrames).toBe(1);
    scheduler.advanceBy(45);
    await macrotask();
    expect(sttFake.sessions[0]?.pushedFrames).toBe(3);
    scheduler.advanceBy(40);
    await macrotask();
    expect(sttFake.sessions[0]?.pushedFrames).toBe(5);

    await drive(scheduler, 10, 100);
    expect((await result).ok).toBe(true);
    await transcriber.close();
  });

  it("contract: keeps the pace when each timer is 10 ms late", async () => {
    const { clock, scheduler } = virtualTime();
    const late: AdapterScheduler = { schedule: (delayMs, callback) => scheduler.schedule(delayMs + 10, callback) };
    const sttFake = new FakeSttAdapter({ scheduler });
    const transcriber = new SttClipTranscriber(sttFake, { clock, scheduler: late, pace: 1 });

    const result = settle(transcriber.transcribe(ramp(3840), new AbortController().signal));
    await macrotask();
    await drive(scheduler, 24, 10);
    expect(sttFake.sessions[0]?.pushedFrames).toBe(12);

    await drive(scheduler, 10, 100);
    expect((await result).ok).toBe(true);
    await transcriber.close();
  });

  it("contract: does not wait at pace 0", async () => {
    const { clock, scheduler } = virtualTime();
    const sttFake = new FakeSttAdapter({ scheduler });
    const transcriber = new SttClipTranscriber(sttFake, { clock, scheduler, pace: 0 });

    const result = settle(transcriber.transcribe(ramp(1600), new AbortController().signal));
    await macrotask();
    expect(sttFake.sessions[0]?.pushedFrames).toBe(5);
    expect(clock.now()).toBe(0);

    await drive(scheduler, 2, 100);
    expect((await result).ok).toBe(true);
    await transcriber.close();
  });

  it("contract: sends KeepAlive only between calls, and none with keepAliveMs 0", async () => {
    for (const [keepAliveMs, expected] of [
      [undefined, 2],
      [0, 0],
    ] as const) {
      const { clock, scheduler } = virtualTime();
      const sttFake = new FakeSttAdapter({ scheduler });
      const transcriber = new SttClipTranscriber(
        sttFake,
        keepAliveMs === undefined ? { clock, scheduler, pace: 0 } : { clock, scheduler, pace: 0, keepAliveMs },
      );
      const result = settle(transcriber.transcribe(ramp(640), new AbortController().signal));
      await macrotask();
      scheduler.advanceBy(80);
      await macrotask();
      expect((await result).ok).toBe(true);
      await drive(scheduler, 12, 1000);
      expect(sttFake.sessions[0]?.keepAliveCount).toBe(expected);
      await transcriber.close();
    }

    const { clock, scheduler } = virtualTime();
    const sttFake = new FakeSttAdapter({ scheduler });
    const transcriber = new SttClipTranscriber(sttFake, { clock, scheduler, pace: 1 });
    const result = settle(transcriber.transcribe(ramp(96_000), new AbortController().signal));
    await macrotask();
    await drive(scheduler, 60, 100);
    expect(sttFake.sessions[0]?.keepAliveCount).toBe(0);
    await drive(scheduler, 10, 100);
    expect((await result).ok).toBe(true);
    await transcriber.close();
  });

  it("contract: stops on abort, closes the session, and opens a new session for the next call", async () => {
    const { clock, scheduler } = virtualTime();
    const sttFake = new FakeSttAdapter({ scheduler, turns: [{ text: "first" }] });
    const transcriber = new SttClipTranscriber(sttFake, { clock, scheduler, pace: 1 });
    const controller = new AbortController();

    const result = settle(transcriber.transcribe(ramp(1600), controller.signal));
    await macrotask();
    expect(sttFake.sessions[0]?.pushedFrames).toBe(1);
    controller.abort();
    scheduler.advanceBy(1000);
    await macrotask();
    expect(errorOf(await result).name).toBe("AbortError");
    await macrotask();
    expect(sttFake.sessions[0]?.pushedFrames).toBe(1);
    expect(sttFake.sessions[0]?.closed).toBe(true);

    const next = settle(transcriber.transcribe(ramp(320), new AbortController().signal));
    await macrotask();
    expect(sttFake.sessions.length).toBe(2);
    expect(sttFake.sessions[1]?.startedTurnIds).toEqual([2]);
    await drive(scheduler, 10, 100);
    expect(await next).toEqual({ ok: true, value: "first" });
    await transcriber.close();

    const fresh = new FakeSttAdapter({ scheduler });
    const freshTranscriber = new SttClipTranscriber(fresh, { clock, scheduler, pace: 1 });
    const aborted = new AbortController();
    aborted.abort();
    expect(errorOf(await settle(freshTranscriber.transcribe(ramp(320), aborted.signal))).name).toBe("AbortError");
    expect(fresh.sessions.length).toBe(0);
    await freshTranscriber.close();
  });

  it("contract: rejects when the final transcript does not come in finalTimeoutMs", async () => {
    const { clock, scheduler } = virtualTime();
    const sttFake = new FakeSttAdapter({ scheduler, turns: [{ text: "x", latencyMs: 60_000 }] });
    const transcriber = new SttClipTranscriber(sttFake, { clock, scheduler, pace: 0, finalTimeoutMs: 1000 });

    const result = settle(transcriber.transcribe(ramp(640), new AbortController().signal));
    await macrotask();
    scheduler.advanceBy(1000);
    await macrotask();
    expect(errorOf(await result).message).toMatch(/timed out/);
    await macrotask();
    expect(sttFake.sessions[0]?.closed).toBe(true);
    await transcriber.close();
  });

  it("contract: rejects with the same error object as the STT error event", async () => {
    const { clock, scheduler } = virtualTime();
    const sttFake = new FakeSttAdapter({ scheduler, turns: [{ text: "x", latencyMs: 60_000 }] });
    const transcriber = new SttClipTranscriber(sttFake, { clock, scheduler, pace: 0 });
    const error = new AdapterError({ stage: "stt", code: "stt_error", message: "test", retryable: true });

    const result = settle(transcriber.transcribe(ramp(640), new AbortController().signal));
    await macrotask();
    sttFake.sessions[0]?.injectEvent({ type: "error", error });
    await macrotask();
    const settled = await result;
    expect(settled.ok).toBe(false);
    expect(settled.ok ? null : settled.error).toBe(error);
    await transcriber.close();
  });
});

describe("TtsTextSynthesizer (contract)", () => {
  it("contract: joins the TTS audio chunks to the PCM16 samples of the tone", async () => {
    const { clock, scheduler } = virtualTime();
    const ttsFake = new FakeTtsAdapter({ scheduler, defaultDurationMs: 160 });
    const configs: TtsConfig[] = [];
    const adapter: TtsAdapter = {
      name: ttsFake.name,
      capabilities: ttsFake.capabilities,
      open: (cfg) => {
        configs.push(cfg);
        return ttsFake.open(cfg);
      },
    };
    const synthesizer = new TtsTextSynthesizer(adapter, { clock, scheduler });

    const result = settle(synthesizer.synthesize("Order 1 0 4 2 is here.", new AbortController().signal));
    await macrotask();
    scheduler.advanceBy(20);
    await macrotask();
    const settled = await result;
    if (!settled.ok) {
      throw settled.error;
    }
    expect(settled.value).toBeInstanceOf(Int16Array);
    expect(settled.value.length).toBe(3840);
    expect(Array.from(settled.value)).toEqual(Array.from(int16FromPcm16le(makeTonePcm24k(7680))));
    expect(configs).toEqual([{ sampleRate: 24000, channels: 1, encoding: "linear16" }]);
    expect(ttsFake.sessions[0]?.pushedTexts).toEqual(["Order 1 0 4 2 is here."]);
    expect(ttsFake.sessions[0]?.startedTurnIds).toEqual([1]);
    await synthesizer.close();
  });

  it("contract: never calls keepAlive on a TTS session", async () => {
    const { clock, scheduler } = virtualTime();
    const ttsFake = new FakeTtsAdapter({ scheduler });
    let keepAliveCalls = 0;
    const adapter: TtsAdapter = {
      name: ttsFake.name,
      capabilities: ttsFake.capabilities,
      open: async (cfg) => {
        const session = await ttsFake.open(cfg);
        return Object.assign(session, {
          keepAlive: () => {
            keepAliveCalls += 1;
          },
        });
      },
    };
    const synthesizer = new TtsTextSynthesizer(adapter, { clock, scheduler });

    for (const text of ["First text.", "Second text."]) {
      const result = settle(synthesizer.synthesize(text, new AbortController().signal));
      await macrotask();
      await drive(scheduler, 2, 20);
      expect((await result).ok).toBe(true);
    }
    await drive(scheduler, 30, 1000);
    expect(keepAliveCalls).toBe(0);
    expect(ttsFake.sessions[0]?.startedTurnIds).toEqual([1, 2]);
    await synthesizer.close();
  });

  it("contract: stops the TTS turn on abort and closes the session", async () => {
    const { clock, scheduler } = virtualTime();
    const ttsFake = new FakeTtsAdapter({ scheduler });
    const synthesizer = new TtsTextSynthesizer(ttsFake, { clock, scheduler });
    const controller = new AbortController();

    const result = settle(synthesizer.synthesize("Hello there.", controller.signal));
    await macrotask();
    controller.abort();
    scheduler.advanceBy(1000);
    await macrotask();
    expect(errorOf(await result).name).toBe("AbortError");
    await macrotask();
    expect(ttsFake.sessions[0]?.clearedTurnIds).toEqual([1]);
    expect(ttsFake.sessions[0]?.closed).toBe(true);

    const aborted = new AbortController();
    aborted.abort();
    const fresh = new FakeTtsAdapter({ scheduler });
    const freshSynthesizer = new TtsTextSynthesizer(fresh, { clock, scheduler });
    expect(errorOf(await settle(freshSynthesizer.synthesize("Hello.", aborted.signal))).name).toBe("AbortError");
    expect(fresh.sessions.length).toBe(0);
    await synthesizer.close();
    await freshSynthesizer.close();
  });

  it("contract: rejects for no audio, for a stream that does not end in time, and for a text of spaces", async () => {
    const { clock, scheduler } = virtualTime();
    const noAudio = new TtsTextSynthesizer(new ScriptedTtsAdapter("no-audio"), { clock, scheduler });
    const noAudioResult = settle(noAudio.synthesize("Hello.", new AbortController().signal));
    await macrotask();
    await drive(scheduler, 2, 20);
    expect(errorOf(await noAudioResult).message).toMatch(/no audio/);
    await noAudio.close();

    const neverEnds = new TtsTextSynthesizer(new ScriptedTtsAdapter("never-ends"), {
      clock,
      scheduler,
      audioTimeoutMs: 1000,
    });
    const timeoutResult = settle(neverEnds.synthesize("Hello.", new AbortController().signal));
    await macrotask();
    scheduler.advanceBy(1000);
    await macrotask();
    expect(errorOf(await timeoutResult).message).toMatch(/timed out/);
    await neverEnds.close();

    const spaces = new TtsTextSynthesizer(new FakeTtsAdapter({ scheduler }), { clock, scheduler });
    await expect(spaces.synthesize("   ", new AbortController().signal)).rejects.toBeInstanceOf(RangeError);
    await spaces.close();
  });
});
