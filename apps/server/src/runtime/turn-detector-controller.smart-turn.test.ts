// Locked test of subtask S2 (run 20261228-2125-stfix, item f4). The verifier wrote it before the code.
// The real TurnDetectorController with a real SmartTurnTurnDetectorSession: a speech start clears the samples of the
// session, and the pre-roll goes into them 1 time, also when the turn ID is the same.
// A fake score host records the samples of each score call. There is no worker and no model file.
import { describe, expect, it } from "vitest";
import type { SmartTurnScoreHost } from "../adapters/turn-detector/smart-turn-host.js";
import { SmartTurnTurnDetectorAdapter } from "../adapters/turn-detector/smart-turn.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { VirtualClock } from "./clock.js";
import { VirtualTimerScheduler } from "./timers.js";
import { TurnDetectorController, type TurnDetectorErrorReport } from "./turn-detector-controller.js";

const FRAME_SAMPLES = 320;

/** Frame k: 640 B PCM16LE, and each of its 320 samples has the value k. */
function frame(k: number): Uint8Array {
  const bytes = new Uint8Array(2 * FRAME_SAMPLES);
  const view = new DataView(bytes.buffer);
  for (let j = 0; j < FRAME_SAMPLES; j += 1) view.setInt16(2 * j, k, true);
  return bytes;
}

const range = (first: number, last: number): number[] => Array.from({ length: last - first + 1 }, (_, i) => first + i);
const frames = (first: number, last: number): Uint8Array[] => range(first, last).map(frame);

/** The frame numbers of the samples. A block of 320 samples with more than 1 value gives NaN. */
function frameNumbers(samples: Int16Array): number[] {
  const numbers: number[] = [];
  for (let i = 0; i < samples.length; i += FRAME_SAMPLES) {
    const block = samples.subarray(i, i + FRAME_SAMPLES);
    numbers.push(block.length === FRAME_SAMPLES && block.every((value) => value === block[0]) ? block[0]! : Number.NaN);
  }
  return numbers;
}

async function setup(): Promise<{
  readonly controller: TurnDetectorController;
  readonly scored: Int16Array[];
  readonly errors: TurnDetectorErrorReport[];
}> {
  const scored: Int16Array[] = [];
  const host: SmartTurnScoreHost = {
    ready: () => Promise.resolve(),
    score: (_owner, samples) => {
      scored.push(samples);
      return Promise.resolve({ probability: 0.5, preparationMs: 1, inferenceMs: 1 });
    },
  };
  const clock = new VirtualClock();
  const errors: TurnDetectorErrorReport[] = [];
  const adapter = new SmartTurnTurnDetectorAdapter({ host });
  const controller = new TurnDetectorController({
    session: await adapter.open(),
    audio: adapter.capabilities.audio,
    scoreTimeoutMs: 300,
    clock,
    scheduler: new VirtualTimerScheduler(clock),
    turnTimer: new TurnTimer(),
    onError: (report) => errors.push(report),
  });
  return { controller, scored, errors };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe("TurnDetectorController with a Smart Turn session", () => {
  it("a second speech start of the same turn gives the model no repeated frame and no gap", async () => {
    const { controller, scored, errors } = await setup();
    controller.startTurn(1, frames(1, 5));
    for (const f of frames(6, 20)) controller.pushFrame(f);
    controller.onSpeechEnd();
    // The user speaks again in the same turn. The pre-roll has the frames 16 to 20 again.
    controller.startTurn(1, frames(16, 22));
    for (const f of frames(23, 25)) controller.pushFrame(f);
    controller.onSilentWindow(32);
    await settle();

    expect(scored).toHaveLength(1);
    expect(scored[0]).toHaveLength(3200);
    const numbers = frameNumbers(scored[0]!);
    expect(numbers).toEqual(range(16, 25));
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(errors).toEqual([]);
  });

  it("a speech start of a different turn gives the model only the frames of the new turn", async () => {
    const { controller, scored, errors } = await setup();
    controller.startTurn(1, frames(1, 5));
    for (const f of frames(6, 20)) controller.pushFrame(f);
    controller.onSpeechEnd();
    controller.startTurn(2, frames(30, 34));
    for (const f of frames(35, 37)) controller.pushFrame(f);
    controller.onSilentWindow(32);
    await settle();

    expect(scored).toHaveLength(1);
    expect(frameNumbers(scored[0]!)).toEqual(range(30, 37));
    expect(errors).toEqual([]);
  });

  it("a second speech start of the same turn also clears a full ring of 8 s", async () => {
    const { controller, scored, errors } = await setup();
    controller.startTurn(1, frames(1, 5));
    // 450 frames are 9 s, so the ring of 8 s (400 frames) is full and its start has moved.
    for (const f of frames(6, 450)) controller.pushFrame(f);
    controller.onSilentWindow(32);
    await settle();
    expect(frameNumbers(scored[0]!)).toEqual(range(51, 450));

    controller.onVoicedWindow();
    controller.onSpeechEnd();
    controller.startTurn(1, frames(440, 455));
    controller.pushFrame(frame(456));
    controller.onSilentWindow(32);
    await settle();

    expect(scored).toHaveLength(2);
    expect(frameNumbers(scored[1]!)).toEqual(range(440, 456));
    expect(errors).toEqual([]);
  });
});
