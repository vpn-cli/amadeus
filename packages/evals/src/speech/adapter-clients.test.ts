import { FakeSttAdapter } from "@amadeus/server/src/adapters/fakes/fake-stt.js";
import { FakeTtsAdapter, makeTonePcm24k } from "@amadeus/server/src/adapters/fakes/fake-tts.js";
import {
  AdapterError,
  type AdapterScheduler,
  type SttAdapter,
  type SttEvent,
  type SttSession,
  type TtsAdapter,
  type TtsAudioChunk,
  type TtsSession,
} from "@amadeus/server/src/adapters/types.js";
import { VirtualClock } from "@amadeus/server/src/runtime/clock.js";
import { VirtualTimerScheduler } from "@amadeus/server/src/runtime/timers.js";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SPEECH_PACE,
  SPEECH_FRAME_MS,
  SPEECH_FRAME_SAMPLES,
  SttClipTranscriber,
  TtsTextSynthesizer,
} from "./adapter-clients.js";

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/** One macrotask wait. */
const macrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function outcome<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value): Outcome<T> => ({ ok: true, value }),
    (error: unknown): Outcome<T> => ({ ok: false, error }),
  );
}

function failure<T>(result: Outcome<T>): Error {
  if (result.ok) {
    throw new Error("The call resolved, but a rejection was expected.");
  }
  return result.error as Error;
}

function timeSetup(): { clock: VirtualClock; scheduler: VirtualTimerScheduler } {
  const clock = new VirtualClock();
  return { clock, scheduler: new VirtualTimerScheduler(clock) };
}

/** Advances the virtual time in steps. Each step has a macrotask wait before and after the advance. */
async function step(scheduler: VirtualTimerScheduler, count: number, ms: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await macrotask();
    scheduler.advanceBy(ms);
    await macrotask();
  }
}

function samples(length: number, first = 1): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = ((first + i * 331) % 60000) - 30000;
  }
  return out;
}

/** A small STT session that keeps each frame. Its `finalize` gives the next scripted event list at once. */
class FrameKeepingSession implements SttSession {
  readonly calls: string[] = [];
  readonly frames: Uint8Array[] = [];
  readonly frameCopies: Uint8Array[] = [];
  closed = false;
  readonly #script: ((turnId: number) => SttEvent[])[];
  readonly #queue: SttEvent[] = [];
  #waiter: ((result: IteratorResult<SttEvent>) => void) | null = null;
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
        return new Promise((resolve) => {
          this.#waiter = resolve;
        });
      },
    }),
  };

  constructor(script: ((turnId: number) => SttEvent[])[]) {
    this.#script = script;
  }

  startTurn(turnId: number): void {
    this.calls.push(`startTurn(${turnId})`);
  }

  push(frame: Uint8Array): void {
    this.calls.push(`push(${frame.byteLength})`);
    this.frames.push(frame);
    this.frameCopies.push(frame.slice());
  }

  async finalize(turnId: number): Promise<void> {
    this.calls.push(`finalize(${turnId})`);
    const next = this.#script.shift() ?? ((id: number) => [{ type: "final", turnId: id, text: "", fromFinalize: true }]);
    for (const event of next(turnId)) {
      this.emit(event);
    }
  }

  emit(event: SttEvent): void {
    const waiter = this.#waiter;
    if (waiter === null) {
      this.#queue.push(event);
      return;
    }
    this.#waiter = null;
    waiter({ value: event, done: false });
  }

  async close(): Promise<void> {
    this.closed = true;
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.({ value: undefined, done: true });
  }
}

class FrameKeepingAdapter implements SttAdapter {
  readonly name = "frame-keeping-stt";
  readonly capabilities = { streaming: true, partials: true };
  readonly sessions: FrameKeepingSession[] = [];
  readonly #script: ((turnId: number) => SttEvent[])[];

  constructor(script: ((turnId: number) => SttEvent[])[] = []) {
    this.#script = script;
  }

  async open(): Promise<SttSession> {
    const session = new FrameKeepingSession(this.#script);
    this.sessions.push(session);
    return session;
  }
}

/** A TTS adapter whose turn gives the scripted chunks and then ends, or fails, or never ends. */
function scriptedTts(
  mode: { readonly chunks?: readonly TtsAudioChunk[]; readonly fail?: Error; readonly hang?: boolean },
  log: { opens: number; closes: number; keepAlives: number; signals: AbortSignal[] },
): TtsAdapter {
  return {
    name: "scripted-tts",
    capabilities: { streamingInput: true, supportsClear: true },
    open: async (): Promise<TtsSession> => {
      log.opens += 1;
      const session = {
        startTurn: (_turnId: number, signal: AbortSignal) => {
          log.signals.push(signal);
          const chunks = [...(mode.chunks ?? [])];
          return {
            push: () => {},
            end: () => {},
            audio: {
              [Symbol.asyncIterator]: () => ({
                next: (): Promise<IteratorResult<TtsAudioChunk>> => {
                  const chunk = chunks.shift();
                  if (chunk !== undefined) {
                    return Promise.resolve({ value: chunk, done: false });
                  }
                  if (mode.fail !== undefined) {
                    return Promise.reject(mode.fail);
                  }
                  if (mode.hang === true) {
                    return new Promise(() => {});
                  }
                  return Promise.resolve({ value: undefined, done: true });
                },
              }),
            },
          };
        },
        keepAlive: () => {
          log.keepAlives += 1;
        },
        close: async () => {
          log.closes += 1;
        },
      };
      return session;
    },
  };
}

function newLog(): { opens: number; closes: number; keepAlives: number; signals: AbortSignal[] } {
  return { opens: 0, closes: 0, keepAlives: 0, signals: [] };
}

describe("SttClipTranscriber", () => {
  it("opens no session before the first call", async () => {
    const { clock, scheduler } = timeSetup();
    const stt = new FakeSttAdapter({ scheduler, turns: [{ text: "a" }, { text: "b" }, { text: "c" }] });
    const transcriber = new SttClipTranscriber(stt, { clock, scheduler, pace: 0 });
    expect(transcriber.name).toBe("fake-stt");
    expect(DEFAULT_SPEECH_PACE).toBe(1);
    expect(stt.sessions).toHaveLength(0);

    const texts: string[] = [];
    for (let call = 0; call < 3; call += 1) {
      const result = outcome(transcriber.transcribe(samples(320), new AbortController().signal));
      await step(scheduler, 1, 80);
      const settled = await result;
      expect(settled.ok).toBe(true);
      texts.push(settled.ok ? settled.value : "");
    }
    expect(texts).toEqual(["a", "b", "c"]);
    expect(stt.sessions).toHaveLength(1);
    expect(stt.sessions[0]?.startedTurnIds).toEqual([1, 2, 3]);
    expect(stt.sessions[0]?.finalizedTurnIds).toEqual([1, 2, 3]);
    await transcriber.close();
    expect(stt.sessions[0]?.closed).toBe(true);
  });

  it("sends 640 B frames and fills the last frame with zeros", async () => {
    const { clock, scheduler } = timeSetup();
    const adapter = new FrameKeepingAdapter();
    const transcriber = new SttClipTranscriber(adapter, { clock, scheduler, pace: 0 });
    const clip = samples(2 * SPEECH_FRAME_SAMPLES + 1);

    await transcriber.transcribe(clip, new AbortController().signal);
    const session = adapter.sessions[0];
    expect(session?.calls).toEqual(["startTurn(1)", "push(640)", "push(640)", "push(640)", "finalize(1)"]);
    const frames = session?.frames ?? [];
    const view = (frame: Uint8Array): DataView => new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    for (let i = 0; i < clip.length; i += 1) {
      const frame = frames[Math.floor(i / SPEECH_FRAME_SAMPLES)];
      expect(frame).toBeDefined();
      expect(view(frame as Uint8Array).getInt16((i % SPEECH_FRAME_SAMPLES) * 2, true)).toBe(clip[i]);
    }
    expect(Array.from(frames[2]?.subarray(2) ?? [])).toEqual(new Array(638).fill(0));
    // A later push does not change the bytes of an earlier frame.
    frames.forEach((frame, index) => expect(Array.from(frame)).toEqual(Array.from(session?.frameCopies[index] ?? [])));

    await expect(transcriber.transcribe(new Int16Array(0), new AbortController().signal)).rejects.toBeInstanceOf(RangeError);
    expect(session?.calls.filter((call) => call.startsWith("startTurn"))).toEqual(["startTurn(1)"]);
    await transcriber.close();
  });

  it("joins the final texts of the turn", async () => {
    const { clock, scheduler } = timeSetup();
    const adapter = new FrameKeepingAdapter([
      (turnId) => [
        { type: "final", turnId, text: "  Where is ", fromFinalize: false },
        { type: "partial", turnId, text: "Where is my" },
        { type: "final", turnId: turnId + 5, text: "stale", fromFinalize: true },
        { type: "final", turnId, text: "   ", fromFinalize: false },
        { type: "final", turnId, text: "order 7 ", fromFinalize: true },
        { type: "final", turnId, text: "after the end", fromFinalize: false },
      ],
      (turnId) => [{ type: "final", turnId, text: "   ", fromFinalize: true }],
    ]);
    const transcriber = new SttClipTranscriber(adapter, { clock, scheduler, pace: 0 });
    expect(await transcriber.transcribe(samples(320), new AbortController().signal)).toBe("Where is order 7");
    // An empty final text from finalize gives an empty transcript, and the late text of turn 1 is not in it.
    expect(await transcriber.transcribe(samples(320), new AbortController().signal)).toBe("");
    await transcriber.close();
  });

  it("sends one frame each 20 ms at pace 1", async () => {
    const { clock, scheduler } = timeSetup();
    const stt = new FakeSttAdapter({ scheduler, defaultText: "ok" });
    const transcriber = new SttClipTranscriber(stt, { clock, scheduler, pace: 1 });
    const counts: number[] = [];
    const result = outcome(transcriber.transcribe(samples(10 * SPEECH_FRAME_SAMPLES), new AbortController().signal));
    await macrotask();
    counts.push(stt.sessions[0]?.pushedFrames ?? -1);
    for (let i = 0; i < 9; i += 1) {
      scheduler.advanceBy(SPEECH_FRAME_MS);
      await macrotask();
      counts.push(stt.sessions[0]?.pushedFrames ?? -1);
    }
    expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(stt.sessions[0]?.finalizedTurnIds).toEqual([1]);
    await step(scheduler, 1, 80);
    expect(await result).toEqual({ ok: true, value: "ok" });

    // Pace 2 is 2 times real time: one frame each 10 ms.
    const fast = new FakeSttAdapter({ scheduler });
    const fastTranscriber = new SttClipTranscriber(fast, { clock, scheduler, pace: 2 });
    const fastResult = outcome(fastTranscriber.transcribe(samples(5 * SPEECH_FRAME_SAMPLES), new AbortController().signal));
    await macrotask();
    await step(scheduler, 2, 10);
    expect(fast.sessions[0]?.pushedFrames).toBe(3);
    await step(scheduler, 3, 100);
    expect((await fastResult).ok).toBe(true);
    await transcriber.close();
    await fastTranscriber.close();
  });

  it("keeps the pace when the timers are late", async () => {
    const { clock, scheduler } = timeSetup();
    // Each timer fires 50 ms late: the client pushes all frames that are due when it fires.
    const late: AdapterScheduler = { schedule: (delayMs, callback) => scheduler.schedule(delayMs + 50, callback) };
    const stt = new FakeSttAdapter({ scheduler });
    const transcriber = new SttClipTranscriber(stt, { clock, scheduler: late, pace: 1 });
    const result = outcome(transcriber.transcribe(samples(10 * SPEECH_FRAME_SAMPLES), new AbortController().signal));
    await macrotask();
    expect(stt.sessions[0]?.pushedFrames).toBe(1);
    await step(scheduler, 1, 70);
    // At 70 ms, the frames due at 20, 40 and 60 ms are pushed.
    expect(stt.sessions[0]?.pushedFrames).toBe(4);
    await step(scheduler, 1, 70);
    // At 140 ms, the frames due at 80 to 140 ms are pushed.
    expect(stt.sessions[0]?.pushedFrames).toBe(8);
    await step(scheduler, 1, 70);
    expect(stt.sessions[0]?.pushedFrames).toBe(10);
    await step(scheduler, 2, 100);
    expect((await result).ok).toBe(true);
    await transcriber.close();
  });

  it("does not wait at pace 0", async () => {
    const { clock, scheduler } = timeSetup();
    let timers = 0;
    const counting: AdapterScheduler = {
      schedule: (delayMs, callback) => {
        timers += 1;
        return scheduler.schedule(delayMs, callback);
      },
    };
    const adapter = new FrameKeepingAdapter([(turnId) => [{ type: "final", turnId, text: "fast", fromFinalize: true }]]);
    const transcriber = new SttClipTranscriber(adapter, { clock, scheduler: counting, pace: 0, keepAliveMs: 0 });
    const result = outcome(transcriber.transcribe(samples(50 * SPEECH_FRAME_SAMPLES), new AbortController().signal));
    await macrotask();
    expect(await result).toEqual({ ok: true, value: "fast" });
    expect(adapter.sessions[0]?.frames).toHaveLength(50);
    expect(clock.now()).toBe(0);
    // The only timer is the timeout of the final transcript.
    expect(timers).toBe(1);
    expect(() => new SttClipTranscriber(adapter, { pace: -0.5 })).toThrow(RangeError);
    expect(adapter.sessions).toHaveLength(1);
    await transcriber.close();
  });

  it("sends KeepAlive to the STT session only between clips", async () => {
    const { clock, scheduler } = timeSetup();
    const stt = new FakeSttAdapter({ scheduler });
    const transcriber = new SttClipTranscriber(stt, { clock, scheduler, pace: 1, keepAliveMs: 1000 });

    const first = outcome(transcriber.transcribe(samples(50 * SPEECH_FRAME_SAMPLES), new AbortController().signal));
    await macrotask();
    await step(scheduler, 10, 100);
    expect(stt.sessions[0]?.keepAliveCount).toBe(0);
    await step(scheduler, 1, 100);
    expect((await first).ok).toBe(true);
    await step(scheduler, 25, 100);
    expect(stt.sessions[0]?.keepAliveCount).toBe(2);

    // A new call stops the KeepAlive timer, and the end of the call starts it again.
    const second = outcome(transcriber.transcribe(samples(150 * SPEECH_FRAME_SAMPLES), new AbortController().signal));
    await macrotask();
    await step(scheduler, 30, 100);
    expect(stt.sessions[0]?.keepAliveCount).toBe(2);
    await step(scheduler, 2, 100);
    expect((await second).ok).toBe(true);
    await step(scheduler, 11, 100);
    expect(stt.sessions[0]?.keepAliveCount).toBe(3);

    await transcriber.close();
    await step(scheduler, 5, 1000);
    expect(stt.sessions[0]?.keepAliveCount).toBe(3);
    expect(scheduler.liveCount).toBe(0);
  });

  it("stops on abort and opens a new session for the next clip", async () => {
    const { clock, scheduler } = timeSetup();
    const stt = new FakeSttAdapter({ scheduler, turns: [{ text: "second clip" }] });
    const transcriber = new SttClipTranscriber(stt, { clock, scheduler, pace: 1 });
    const controller = new AbortController();
    const result = outcome(transcriber.transcribe(samples(20 * SPEECH_FRAME_SAMPLES), controller.signal));
    await macrotask();
    await step(scheduler, 3, SPEECH_FRAME_MS);
    expect(stt.sessions[0]?.pushedFrames).toBe(4);
    controller.abort();
    await macrotask();
    expect(failure(await result).name).toBe("AbortError");
    await step(scheduler, 5, 100);
    expect(stt.sessions[0]?.pushedFrames).toBe(4);
    expect(stt.sessions[0]?.finalizedTurnIds).toEqual([]);
    expect(stt.sessions[0]?.closed).toBe(true);

    const next = outcome(transcriber.transcribe(samples(320), new AbortController().signal));
    await step(scheduler, 1, 80);
    expect(await next).toEqual({ ok: true, value: "second clip" });
    expect(stt.sessions).toHaveLength(2);
    expect(stt.sessions[1]?.startedTurnIds).toEqual([2]);

    const before = new AbortController();
    before.abort();
    const opened = stt.sessions.length;
    const fresh = new SttClipTranscriber(stt, { clock, scheduler });
    expect(failure(await outcome(fresh.transcribe(samples(320), before.signal))).name).toBe("AbortError");
    expect(stt.sessions).toHaveLength(opened);
    await transcriber.close();
    await fresh.close();
  });

  it("rejects when the final transcript does not come in time", async () => {
    const { clock, scheduler } = timeSetup();
    const stt = new FakeSttAdapter({ scheduler, turns: [{ text: "late", latencyMs: 5000 }, { text: "on time" }] });
    const transcriber = new SttClipTranscriber(stt, { clock, scheduler, pace: 0, finalTimeoutMs: 2000 });
    const result = outcome(transcriber.transcribe(samples(320), new AbortController().signal));
    await step(scheduler, 1, 1999);
    expect(stt.sessions[0]?.closed).toBe(false);
    await step(scheduler, 1, 1);
    const error = failure(await result);
    expect(error.message).toMatch(/timed out/);
    expect(stt.sessions[0]?.closed).toBe(true);

    const next = outcome(transcriber.transcribe(samples(320), new AbortController().signal));
    await step(scheduler, 1, 80);
    expect(await next).toEqual({ ok: true, value: "on time" });
    expect(stt.sessions[1]?.startedTurnIds).toEqual([2]);
    await transcriber.close();
  });

  it("rejects with the error of an STT error event", async () => {
    const { clock, scheduler } = timeSetup();
    const scripted = new AdapterError({ stage: "stt", code: "stt_drop", message: "dropped", retryable: true });
    const stt = new FakeSttAdapter({ scheduler, turns: [{ text: "", error: scripted }] });
    const transcriber = new SttClipTranscriber(stt, { clock, scheduler, pace: 0 });
    const result = outcome(transcriber.transcribe(samples(320), new AbortController().signal));
    await step(scheduler, 1, 80);
    const settled = await result;
    expect(settled.ok ? null : settled.error).toBe(scripted);
    expect(stt.sessions[0]?.closed).toBe(true);

    // An error event in the frame pushes stops the pushes.
    const injected = new AdapterError({ stage: "stt", code: "stt_error", message: "bad audio", retryable: false });
    const paced = new SttClipTranscriber(stt, { clock, scheduler, pace: 1 });
    const pacedResult = outcome(paced.transcribe(samples(20 * SPEECH_FRAME_SAMPLES), new AbortController().signal));
    await macrotask();
    const session = stt.sessions[1];
    session?.injectEvent({ type: "error", error: injected });
    await macrotask();
    const pacedSettled = await pacedResult;
    expect(pacedSettled.ok ? null : pacedSettled.error).toBe(injected);
    await step(scheduler, 5, 100);
    expect(session?.pushedFrames).toBe(1);
    expect(session?.closed).toBe(true);
    await transcriber.close();
    await paced.close();
  });
});

describe("TtsTextSynthesizer", () => {
  it("joins the TTS audio chunks to PCM16 samples", async () => {
    const { clock, scheduler } = timeSetup();
    // 41 ms of audio is 1968 bytes, in chunks of 333 bytes (odd sizes), with an odd byte at the end.
    const tts = new FakeTtsAdapter({ scheduler, turns: [{ durationMs: 41, chunkBytes: 333, trailingOddByte: true }] });
    const synthesizer = new TtsTextSynthesizer(tts, { clock, scheduler });
    expect(synthesizer.name).toBe("fake-tts");
    expect(tts.sessions).toHaveLength(0);
    const result = outcome(synthesizer.synthesize("Your order is ready.", new AbortController().signal));
    await step(scheduler, 1, 20);
    const settled = await result;
    if (!settled.ok) {
      throw settled.error;
    }
    const tone = makeTonePcm24k(1969);
    const view = new DataView(tone.buffer);
    const expected = Array.from({ length: 984 }, (_, i) => view.getInt16(i * 2, true));
    expect(Array.from(settled.value)).toEqual(expected);
    expect(tts.sessions[0]?.pushedTexts).toEqual(["Your order is ready."]);

    const again = outcome(synthesizer.synthesize("Thanks.", new AbortController().signal));
    await step(scheduler, 1, 20);
    expect((await again).ok).toBe(true);
    expect(tts.sessions).toHaveLength(1);
    expect(tts.sessions[0]?.startedTurnIds).toEqual([1, 2]);
    await synthesizer.close();
    expect(tts.sessions[0]?.closed).toBe(true);
  });

  it("sends no KeepAlive to the TTS session", async () => {
    const { clock, scheduler } = timeSetup();
    const log = newLog();
    const tone = makeTonePcm24k(480);
    const synthesizer = new TtsTextSynthesizer(scriptedTts({ chunks: [{ type: "audio", pcm24k: tone }] }, log), {
      clock,
      scheduler,
    });
    for (let i = 0; i < 3; i += 1) {
      expect((await synthesizer.synthesize(`Text ${i}.`, new AbortController().signal)).length).toBe(240);
      await step(scheduler, 10, 1000);
    }
    expect(log.keepAlives).toBe(0);
    expect(log.opens).toBe(1);
    expect(scheduler.liveCount).toBe(0);
    await synthesizer.close();
    expect(log.closes).toBe(1);
  });

  it("stops the TTS turn on abort", async () => {
    const { clock, scheduler } = timeSetup();
    const log = newLog();
    const synthesizer = new TtsTextSynthesizer(scriptedTts({ hang: true }, log), { clock, scheduler });
    const controller = new AbortController();
    const result = outcome(synthesizer.synthesize("Hello.", controller.signal));
    await macrotask();
    expect(log.signals[0]?.aborted).toBe(false);
    controller.abort();
    await macrotask();
    expect(failure(await result).name).toBe("AbortError");
    expect(log.signals[0]?.aborted).toBe(true);
    expect(log.closes).toBe(1);
    expect(scheduler.liveCount).toBe(0);

    // A stream failure also closes the session, and the next call opens a new session.
    const streamError = new Error("socket closed");
    const failing = new TtsTextSynthesizer(scriptedTts({ fail: streamError }, log), { clock, scheduler });
    expect(failure(await outcome(failing.synthesize("Hello.", new AbortController().signal)))).toBe(streamError);
    expect(log.opens).toBe(2);
    expect(log.closes).toBe(2);
    expect(failure(await outcome(failing.synthesize("Hello.", new AbortController().signal)))).toBe(streamError);
    expect(log.opens).toBe(3);

    const before = new AbortController();
    before.abort();
    expect(failure(await outcome(synthesizer.synthesize("Hello.", before.signal))).name).toBe("AbortError");
    expect(log.opens).toBe(3);
    await synthesizer.close();
    await failing.close();
  });

  it("rejects when the TTS gives no audio", async () => {
    const { clock, scheduler } = timeSetup();
    const log = newLog();
    const onlyFlushed = new TtsTextSynthesizer(
      scriptedTts({ chunks: [{ type: "flushed", flushedChars: 6 }, { type: "audio", pcm24k: new Uint8Array(1) }] }, log),
      { clock, scheduler },
    );
    expect(failure(await outcome(onlyFlushed.synthesize("Hello.", new AbortController().signal))).message).toMatch(
      /no audio/,
    );
    await expect(onlyFlushed.synthesize(" \t ", new AbortController().signal)).rejects.toBeInstanceOf(RangeError);
    expect(log.opens).toBe(1);
    await onlyFlushed.close();
  });

  it("rejects when the TTS audio does not end in time", async () => {
    const { clock, scheduler } = timeSetup();
    const log = newLog();
    const synthesizer = new TtsTextSynthesizer(
      scriptedTts({ chunks: [{ type: "audio", pcm24k: makeTonePcm24k(96) }], hang: true }, log),
      { clock, scheduler, audioTimeoutMs: 500 },
    );
    const result = outcome(synthesizer.synthesize("Hello.", new AbortController().signal));
    await step(scheduler, 1, 499);
    expect(log.closes).toBe(0);
    await step(scheduler, 1, 1);
    const error = failure(await result);
    expect(error.message).toMatch(/timed out/);
    expect(error.name).not.toBe("AbortError");
    expect(log.signals[0]?.aborted).toBe(true);
    expect(log.closes).toBe(1);
    await synthesizer.close();
  });
});
