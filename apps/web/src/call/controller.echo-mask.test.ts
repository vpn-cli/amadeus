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

/** 3 replies of the agent, one each 6 s. `caller` gives the start times of the caller. */
function scene(options: { echoGain: number; callerAtMs?: readonly number[] }): Scene {
  const total = 22_000 * RATE;
  const played = new Float32Array(total);
  const replies = AGENT_LINES.map((line, i) => {
    const startMs = 1000 + i * 6000;
    played.set(line.subarray(0, 5000 * RATE), startMs * RATE);
    return { turnId: i + 1, startMs, endMs: startMs + Math.min(5000, line.length / RATE) };
  });
  const mic = new Float32Array(total);
  let low = 0;
  for (let i = 0; i < total && options.echoGain > 0; i += 1) {
    low += 0.6 * ((played[i - ECHO_DELAY_MS * RATE] ?? 0) - low);
    // The echo comes through for 900 ms, then the mic is silent for 300 ms.
    const isOpen = (i / RATE) % 1200 < 900;
    mic[i] = isOpen ? options.echoGain * low : 0;
  }
  for (const atMs of options.callerAtMs ?? []) {
    CALLER.forEach((s, i) => {
      mic[atMs * RATE + i] = (mic[atMs * RATE + i] ?? 0) + s;
    });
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
