// The echo test on synthetic audio: a fixture is the agent, and the mic gets this audio after a
// delay, with a lower level, a low-pass filter (a speaker) and noise. A fixture of a different
// speaker is the caller. No recording of a real call is in this file and no test needs an API key.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseWav } from "@amadeus/audio";
import { describe, expect, it } from "vitest";
import { BoxDecimator, ECHO_SAMPLE_RATE } from "../audio/echo-reference.js";
import {
  ECHO_FOLLOW_STEP_MS,
  ECHO_REFERENCE_SAMPLES,
  ECHO_WINDOW_SAMPLES,
  EchoFollower,
  detectEcho,
  type EchoMatch,
} from "./echo-guard.js";

const PER_MS = ECHO_SAMPLE_RATE / 1000;
const LEAD_MS = 1800;

function fixture(name: string): Float32Array {
  const bytes = readFileSync(resolve(import.meta.dirname, "../../../../fixtures/audio", name));
  const wav = parseWav(new Uint8Array(bytes));
  expect(wav.sampleRate).toBe(16000);
  return Float32Array.from(new BoxDecimator(4).process(wav.samples), (s) => s / 32768);
}

const AGENTS = ["bench-20turns/line-01.wav", "bench-20turns/line-04.wav", "bench-20turns/line-07.wav"];
const CALLER = fixture("speech-normal.wav");
const DELAYS_MS = [20, 150, 400, 700, 1100, 1450];
const LEVELS_DB = [-6, -20];

/** The time (ms) of the first sound: 100 ms after the first loud 20 ms block, as the VAD gives it. */
function speechStartMs(samples: Float32Array): number {
  const block = 20 * PER_MS;
  for (let i = 0; i + block <= samples.length; i += block) {
    let sum = 0;
    for (let k = 0; k < block; k += 1) {
      sum += (samples[i + k] ?? 0) ** 2;
    }
    if (Math.sqrt(sum / block) > 0.02) {
      return i / PER_MS + 130;
    }
  }
  throw new Error("no speech in the fixture");
}

/** The played audio: LEAD_MS of silence, then the agent. */
function playedAudio(agent: Float32Array, tailMs = 1600): Float32Array {
  const out = new Float32Array(LEAD_MS * PER_MS + agent.length + tailMs * PER_MS);
  out.set(agent, LEAD_MS * PER_MS);
  return out;
}

/** The mic signal: the played audio after `delayMs`, at `levelDb`, low-pass, with a small noise. */
function echoOf(played: Float32Array, delayMs: number, levelDb: number): Float32Array {
  const gain = 10 ** (levelDb / 20);
  const out = new Float32Array(played.length);
  let low = 0;
  let seed = 1;
  for (let i = 0; i < out.length; i += 1) {
    low += 0.6 * ((played[i - delayMs * PER_MS] ?? 0) - low);
    seed = (seed * 48271) % 2147483647;
    out[i] = gain * low + 0.0005 * (seed / 1073741823 - 1);
  }
  return out;
}

function testAt(mic: Float32Array, played: Float32Array, endMs: number): EchoMatch {
  const end = Math.round(endMs * PER_MS);
  return detectEcho(
    mic.subarray(end - ECHO_WINDOW_SAMPLES, end),
    played.subarray(end - ECHO_REFERENCE_SAMPLES, end),
  );
}

/** Runs the follower from `fromMs`. Gives the time after `fromMs` at which it finds the caller. */
function follow(
  mic: Float32Array,
  played: Float32Array,
  delayMs: number,
  fromMs: number,
  toMs: number,
): number | null {
  const follower = new EchoFollower(delayMs);
  for (let ms = fromMs + ECHO_FOLLOW_STEP_MS; ms <= toMs; ms += ECHO_FOLLOW_STEP_MS) {
    const end = Math.round(ms * PER_MS);
    if (
      follower.next(
        mic.subarray(end - ECHO_WINDOW_SAMPLES, end),
        played.subarray(end - ECHO_REFERENCE_SAMPLES, end),
      )
    ) {
      return ms - fromMs;
    }
  }
  return null;
}

describe("detectEcho", () => {
  for (const name of AGENTS) {
    for (const delayMs of DELAYS_MS) {
      for (const levelDb of LEVELS_DB) {
        it(`finds the echo of ${name} at ${delayMs} ms and ${levelDb} dB`, () => {
          const agent = fixture(name);
          const played = playedAudio(agent);
          const mic = echoOf(played, delayMs, levelDb);
          const match = testAt(mic, played, LEAD_MS + delayMs + speechStartMs(agent));
          expect(match.isEcho).toBe(true);
          expect(Math.abs(match.delayMs - delayMs)).toBeLessThanOrEqual(2);
        });
      }
    }
  }

  it("calls the caller an echo in few cases while the agent speaks with no echo, and corrects each", () => {
    let tests = 0;
    let wrong = 0;
    const startMs = speechStartMs(CALLER);
    for (const name of AGENTS) {
      const agent = fixture(name);
      const played = playedAudio(agent);
      // The caller starts at different times of the reply.
      for (let atMs = 200; atMs + 300 < agent.length / PER_MS; atMs += 100) {
        const mic = new Float32Array(played.length);
        const from = (LEAD_MS + atMs) * PER_MS;
        mic.set(CALLER.subarray(0, mic.length - from), from);
        const onsetMs = LEAD_MS + atMs + startMs;
        const match = testAt(mic, played, onsetMs);
        tests += 1;
        if (match.isEcho) {
          wrong += 1;
          const foundMs = follow(mic, played, match.delayMs, onsetMs, onsetMs + 600);
          expect(foundMs, `${name} at ${atMs} ms`).not.toBeNull();
        }
      }
    }
    expect(tests).toBeGreaterThan(30);
    expect(wrong / tests).toBeLessThanOrEqual(0.05);
  });

  it("gives no echo when nothing played and when the mic is silent", () => {
    const silence = new Float32Array(ECHO_REFERENCE_SAMPLES);
    const speech = CALLER.subarray(4000, 4000 + ECHO_REFERENCE_SAMPLES);
    expect(detectEcho(speech.subarray(0, ECHO_WINDOW_SAMPLES), silence)).toEqual({
      isEcho: false,
      correlation: 0,
      delayMs: 0,
    });
    expect(detectEcho(new Float32Array(ECHO_WINDOW_SAMPLES), speech).isEcho).toBe(false);
  });
});

describe("the delay of the last echo", () => {
  const agent = fixture("bench-20turns/line-04.wav");
  const played = playedAudio(agent);
  const mic = echoOf(played, 700, -20);
  // A low-pass noise on top of the echo gives a correlation between the 2 limits.
  let seed = 7;
  let rumble = 0;
  for (let i = 0; i < mic.length; i += 1) {
    seed = (seed * 48271) % 2147483647;
    rumble += 0.2 * (seed / 1073741823 - 1 - rumble);
    mic[i] = (mic[i] ?? 0) + 0.05 * rumble;
  }
  const end = Math.round((LEAD_MS + 700 + speechStartMs(agent)) * PER_MS);
  const micTail = mic.subarray(end - ECHO_WINDOW_SAMPLES, end);
  const playedTail = played.subarray(end - ECHO_REFERENCE_SAMPLES, end);

  it("makes a weaker match at the same delay an echo", () => {
    const first = detectEcho(micTail, playedTail);
    expect(first.correlation).toBeGreaterThanOrEqual(0.45);
    expect(first.correlation).toBeLessThan(0.6);
    expect(first.isEcho).toBe(false);
    expect(detectEcho(micTail, playedTail, 640).isEcho).toBe(true);
    expect(detectEcho(micTail, playedTail, 600).isEcho).toBe(false);
  });
});

describe("a gap in the mic audio", () => {
  it("does not count in the correlation, also when a very quiet echo is in it", () => {
    const played = playedAudio(fixture(AGENTS[0]!));
    const quietEcho = echoOf(played, 700, -70);
    for (let ms = LEAD_MS + 1000; ms < LEAD_MS + 3000; ms += 100) {
      const mic = quietEcho.slice();
      const from = (ms - 120) * PER_MS;
      // The caller speaks in the last 120 ms of the window.
      mic.set(CALLER.subarray(2000 * PER_MS, 2120 * PER_MS), from);
      const match = testAt(mic, played, ms);
      expect(match.correlation, `${ms}`).toBeLessThanOrEqual(1.001);
    }
  });
});

describe("EchoFollower", () => {
  const agent = fixture("bench-20turns/line-04.wav");
  const played = playedAudio(agent);
  const delayMs = 700;
  const fromMs = LEAD_MS + delayMs + speechStartMs(agent);
  const toMs = LEAD_MS + delayMs + agent.length / PER_MS + 200;

  it("does not find a caller in an echo until its end", () => {
    for (const levelDb of LEVELS_DB) {
      expect(follow(echoOf(played, delayMs, levelDb), played, delayMs, fromMs, toMs)).toBeNull();
    }
  });

  it("finds a caller who starts to speak during the echo", () => {
    const mic = echoOf(played, delayMs, -20);
    const callerStart = Math.round((fromMs + 300) * PER_MS);
    for (let i = callerStart; i < mic.length; i += 1) {
      mic[i] = (mic[i] ?? 0) + (CALLER[i - callerStart] ?? 0);
    }
    const foundMs = follow(mic, played, delayMs, fromMs, toMs);
    expect(foundMs).not.toBeNull();
    expect(foundMs!).toBeGreaterThan(300);
    expect(foundMs!).toBeLessThanOrEqual(300 + speechStartMs(CALLER) + 500);
  });

  it("does not take a quiet sound without the echo for the caller", () => {
    const quiet = CALLER.map((s) => s * 0.002);
    expect(follow(quiet, new Float32Array(quiet.length), delayMs, 2000, 4000)).toBeNull();
  });
});
