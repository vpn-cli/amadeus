// @vitest-environment node
// The echo mask in the call controller, with the real client VAD and synthetic calls. The agent is a
// fixture, and the mic gets its echo after 700 ms with gaps, as the audio processing of a browser
// makes them. A fixture of a different speaker is the caller. No recording of a real call is here,
// and no test needs an API key.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseWav } from "@amadeus/audio";
import { beforeAll, describe, expect, it } from "vitest";
import { BoxDecimator, ECHO_SAMPLE_RATE } from "../audio/echo-reference.js";
import { replayCall, type ReplayReply, type ReplayResult } from "./__test__/call-replay.js";
import { loadReplayVadModel, type ReplayVadModel } from "./__test__/replay-vad.js";
import { HOLD_FRAMES } from "./echo-mask.js";

const RATE = 16; // samples for each ms
const ECHO_DELAY_MS = 700;
const FRAME = 20 * RATE;

function fixture(name: string): Float32Array {
  const path = resolve(import.meta.dirname, "../../../../fixtures/audio", name);
  const wav = parseWav(new Uint8Array(readFileSync(path)));
  return Float32Array.from(wav.samples, (s) => s / 32768);
}

const AGENT_LINES = ["line-01.wav", "line-04.wav", "line-07.wav"].map((name) =>
  fixture(`bench-20turns/${name}`),
);
/** One sentence of the caller, with a short silence before it. */
const CALLER = fixture("speech-normal.wav").subarray(1500 * RATE, 4000 * RATE);

interface Scene {
  readonly mic: Int16Array;
  readonly played: Float32Array;
  readonly replies: readonly ReplayReply[];
}

interface SceneOptions {
  readonly echoGain: number;
  /** The echo stops at this time, for example when the caller connects headphones. */
  readonly echoEndMs?: number;
  /** The start times of the caller. */
  readonly callerAtMs?: readonly number[];
  readonly callerGain?: number;
  /** The start of a noise of 80 ms, for example a cough. */
  readonly noiseAtMs?: number;
}

/** 3 replies of the agent, one each 6 s. */
function scene(options: SceneOptions): Scene {
  const total = 22_000 * RATE;
  const played = new Float32Array(total);
  const replies = AGENT_LINES.map((line, i) => {
    const startMs = 1000 + i * 6000;
    played.set(line.subarray(0, 5000 * RATE), startMs * RATE);
    return { turnId: i + 1, startMs, endMs: startMs + Math.min(5000, line.length / RATE) };
  });
  const mic = new Float32Array(total);
  let low = 0;
  const echoEnd = options.echoGain > 0 ? (options.echoEndMs ?? 22_000) * RATE : 0;
  for (let i = 0; i < echoEnd; i += 1) {
    low += 0.6 * ((played[i - ECHO_DELAY_MS * RATE] ?? 0) - low);
    // The echo comes through for 900 ms, then the mic is silent for 300 ms.
    const isOpen = (i / RATE) % 1200 < 900;
    mic[i] = isOpen ? options.echoGain * low : 0;
  }
  for (const atMs of options.callerAtMs ?? []) {
    CALLER.forEach((s, i) => {
      mic[atMs * RATE + i] = (mic[atMs * RATE + i] ?? 0) + s * (options.callerGain ?? 1);
    });
  }
  if (options.noiseAtMs !== undefined) {
    let state = 11;
    for (let i = 0; i < 80 * RATE; i += 1) {
      state = (state * 48271) % 2147483647;
      mic[options.noiseAtMs * RATE + i]! += 0.3 * (state / 1073741823 - 1);
    }
  }
  return {
    mic: Int16Array.from(mic, (s) => Math.max(-32768, Math.min(32767, Math.round(s * 32767)))),
    played: Float32Array.from(new BoxDecimator((RATE * 1000) / ECHO_SAMPLE_RATE).process(played)),
    replies,
  };
}

let model: ReplayVadModel;
const run = (input: Scene): Promise<ReplayResult> =>
  replayCall({ ...input, vad: model.createVad() });

/** The ms of speech that a VAD finds in the sent audio, between 2 times. */
async function sentSpeechMs(sent: Int16Array, fromMs: number, toMs: number): Promise<number> {
  const probabilities = await model.speechProbabilities(sent.slice(fromMs * RATE, toMs * RATE));
  return probabilities.filter((p) => p >= 0.5).length * 32;
}

/** The part of the frames of the mic audio that went to the server with no change. */
function unchangedShare(input: Scene, result: ReplayResult, fromMs: number, toMs: number): number {
  let same = 0;
  const from = fromMs / 20;
  const to = toMs / 20;
  for (let f = from; f < to; f += 1) {
    const mic = input.mic.subarray(f * FRAME, (f + 1) * FRAME);
    const sent = result.sent.subarray(f * FRAME, (f + 1) * FRAME);
    same += mic.every((s, i) => s === sent[i]) ? 1 : 0;
  }
  return same / (to - from);
}

/** The time in CALLER of its first and its last loud 20 ms. */
function loudRange(samples: Float32Array): { readonly fromMs: number; readonly toMs: number } {
  const loud: number[] = [];
  for (let ms = 0; (ms + 20) * RATE <= samples.length; ms += 20) {
    const part = samples.subarray(ms * RATE, (ms + 20) * RATE);
    if (Math.sqrt(part.reduce((sum, s) => sum + s * s, 0) / part.length) > 0.02) {
      loud.push(ms);
    }
  }
  return { fromMs: loud[0]!, toMs: loud.at(-1)! + 20 };
}

beforeAll(async () => {
  model = await loadReplayVadModel();
}, 30_000);

describe("VoiceCallController echo mask", { timeout: 30_000 }, () => {
  it("sends silence for the echo of the agent after the first echo, and does not stop it", async () => {
    const input = scene({ echoGain: 0.5 });
    const result = await run(input);
    expect(result.stops).toEqual([]);
    expect(result.telemetry.echoOnsetCount).toBeGreaterThanOrEqual(2);
    expect(await sentSpeechMs(input.mic, 7000, 20_000)).toBeGreaterThan(3000);
    expect(await sentSpeechMs(result.sent, 7000, 20_000)).toBe(0);
  });

  it("does not change the number of frames, and a frame waits only in the echo time", async () => {
    const input = scene({ echoGain: 0.5 });
    const result = await run(input);
    expect(result.sent.length).toBe(input.mic.length);
    expect(Math.max(...result.holdMs)).toBe(HOLD_FRAMES * 20);
    const lastEchoMs = input.replies.at(-1)!.endMs + ECHO_DELAY_MS;
    expect(Math.max(...result.holdMs.slice((lastEchoMs + 400) / 20))).toBe(0);
  });

  it("stops the agent for a caller over the echo and sends the start of the words", async () => {
    const atMs = 8600;
    // The browser makes the echo quieter than the caller. For an equal level, see docs/DESIGN.md.
    const input = scene({ echoGain: 0.15, callerAtMs: [atMs] });
    const result = await run(input);
    const { fromMs, toMs } = loudRange(CALLER);
    expect(result.stops).toHaveLength(1);
    expect(result.stops[0]!.turnId).toBe(2);
    expect(result.stops[0]!.atMs - (atMs + fromMs)).toBeLessThanOrEqual(500);
    expect(unchangedShare(input, result, atMs + fromMs, atMs + fromMs + 400)).toBeGreaterThanOrEqual(0.9);
    expect(unchangedShare(input, result, atMs + fromMs, atMs + toMs)).toBeGreaterThanOrEqual(0.9);
  });

  it("does not stop the agent for a short noise in a gap of the echo", async () => {
    for (const noiseAtMs of [8200, 8280, 10_600, 14_200]) {
      const result = await run(scene({ echoGain: 0.3, noiseAtMs }));
      expect(result.stops, `${noiseAtMs}`).toEqual([]);
    }
  });

  it("finds a caller after the end of the echo, and sends the words", async () => {
    const { fromMs, toMs } = loudRange(CALLER);
    // [start, gain, latest stop, part of the frames that the server gets]. The first 2 callers are
    // very quiet, and they start before the mask goes to standby.
    for (const [atMs, callerGain, stopMs, minShare] of [
      [13_600, 0.05, 14_640, 0.6],
      [14_000, 0.05, 14_720, 0.8],
      [14_600, 0.1, 15_140, 1],
      [14_600, 1, 14_820, 1],
    ] as const) {
      const input = scene({ echoGain: 0.5, echoEndMs: 12_000, callerAtMs: [atMs], callerGain });
      const result = await run(input);
      const label = `${atMs} ms, gain ${callerGain}`;
      expect(result.stops.map((s) => s.turnId), label).toEqual([3]);
      expect(result.stops[0]!.atMs, label).toBeLessThanOrEqual(stopMs);
      const share = unchangedShare(input, result, atMs + fromMs, atMs + toMs);
      expect(share, label).toBeGreaterThanOrEqual(minShare);
    }
  });

  it("has no wait and no mask after the caller connected headphones", async () => {
    const input = scene({ echoGain: 0.5, echoEndMs: 12_000, callerAtMs: [13_600] });
    const result = await replayCall({ ...input, vad: model.createVad(), deviceChangeAtMs: 12_000 });
    expect(result.stops.map((s) => s.turnId)).toEqual([3]);
    expect(Math.max(...result.holdMs.slice(12_100 / 20))).toBe(0);
    expect(unchangedShare(input, result, 12_100, 20_000)).toBe(1);
  });

  it("changes nothing in a call with no echo, also when the caller speaks over the agent", async () => {
    const input = scene({ echoGain: 0, callerAtMs: [1600, 8600, 13_800] });
    const result = await run(input);
    expect(result.telemetry.echoOnsetCount).toBe(0);
    expect(result.stops.map((s) => s.turnId)).toEqual([1, 2, 3]);
    expect(Math.max(...result.holdMs)).toBe(0);
    expect(result.sent.every((s, i) => s === input.mic[i])).toBe(true);
    expect(result.sent.length).toBe(input.mic.length);
  });
});
