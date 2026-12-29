/**
 * A synthetic call in which the first reply of the agent has an echo of a Bluetooth speaker in a room.
 * The agent and the caller are fixtures. No recording of a real call is here.
 *
 * The echo agrees with the played audio as weakly as in the live calls: the room adds 2 reflections,
 * the speaker cuts the loud parts, and the delay moves by up to 12 ms.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseWav } from "@amadeus/audio";
import { BoxDecimator, ECHO_SAMPLE_RATE } from "../../audio/echo-reference.js";
import type { ReplayReply } from "./call-replay.js";

export const RATE = 16; // samples for each ms
/** The start of the reply. */
export const REPLY_AT_MS = 1000;
const REPLY_MS = 5000;

function fixture(name: string): Float32Array {
  const file = resolve(import.meta.dirname, "../../../../../fixtures/audio", name);
  return Float32Array.from(parseWav(new Uint8Array(readFileSync(file))).samples, (s) => s / 32768);
}

/** One sentence of the caller, from its first loud sound. */
export const CALLER = fixture("speech-normal.wav").subarray(1740 * RATE, 4000 * RATE);

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 1073741823 - 1;
  };
}

/** The first loud sample of a line, so that each reply starts with speech. */
function firstSound(line: Float32Array): number {
  return Math.max(0, line.findIndex((s) => Math.abs(s) > 0.02));
}

export interface FirstReplySceneOptions {
  /** The number of the fixture line of the agent, 1 to 20. */
  readonly line: number;
  readonly delayMs?: number;
  /** The level of the echo. 0 is a call with no echo. */
  readonly echoGain?: number;
  /** The parts [from, to) of the reply in ms that the browser lets through. */
  readonly openParts?: ReadonlyArray<readonly [number, number]>;
  /** The start of the caller, in ms after the start of the reply. */
  readonly callerAtMs?: number;
}

export interface FirstReplyScene {
  readonly mic: Int16Array;
  readonly played: Float32Array;
  readonly replies: readonly ReplayReply[];
}

export function firstReplyScene(options: FirstReplySceneOptions): FirstReplyScene {
  const { delayMs = 660, echoGain = 0.5, openParts } = options;
  const total = (REPLY_AT_MS + REPLY_MS + 2500) * RATE;
  const line = fixture(`bench-20turns/line-${String(options.line).padStart(2, "0")}.wav`);
  const played = new Float32Array(total);
  const from = firstSound(line);
  played.set(line.subarray(from, from + REPLY_MS * RATE), REPLY_AT_MS * RATE);

  const next = random(17 * options.line + delayMs);
  const mic = Float32Array.from(played, () => 0.0005 * next());
  let low = 0;
  let shift = 0;
  for (let i = 0; i < total; i += 1) {
    if (i % (120 * RATE) === 0) {
      shift = Math.round(12 * RATE * next());
    }
    const at = (ms: number) => played[i - (delayMs + ms) * RATE - shift] ?? 0;
    low += 0.6 * (at(0) + 0.7 * at(23) + 0.5 * at(41) - low);
    const echoMs = i / RATE - REPLY_AT_MS - delayMs;
    const isOpen = openParts?.some(([a, b]) => echoMs >= a && echoMs < b) ?? true;
    mic[i]! += isOpen ? echoGain * Math.tanh(3 * low) : 0;
  }
  if (options.callerAtMs !== undefined) {
    const start = (REPLY_AT_MS + options.callerAtMs) * RATE;
    CALLER.forEach((s, i) => {
      mic[start + i] = (mic[start + i] ?? 0) + s;
    });
  }
  const endMs = REPLY_AT_MS + Math.min(REPLY_MS, (line.length - from) / RATE);
  return {
    mic: Int16Array.from(mic, (s) => Math.max(-32768, Math.min(32767, Math.round(s * 32767)))),
    played: Float32Array.from(new BoxDecimator((RATE * 1000) / ECHO_SAMPLE_RATE).process(played)),
    replies: [{ turnId: 1, startMs: REPLY_AT_MS, endMs }],
  };
}
