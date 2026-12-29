// Locked test of subtask S2 (run 20261228-2125-stfix, item f4). The verifier wrote it before the code.
// Queue row 75, stfix-f1: a second speech start of the same turn keeps the samples, and only new frames go in.
// The real executors of the turn detector, the real TurnDetectorController and a real SmartTurnTurnDetectorSession:
// the model gets each frame of the turn 1 time, also when the pre-roll has frames of the turn again.
// A fake score host records the samples of each score call. There is no worker and no model file.
import { describe, expect, it } from "vitest";
import { PreRollRing } from "../vad/preroll.js";
import type { SmartTurnScoreHost } from "../adapters/turn-detector/smart-turn-host.js";
import { SmartTurnTurnDetectorAdapter } from "../adapters/turn-detector/smart-turn.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { VirtualClock } from "./clock.js";
import type { RuntimeExecutorContext } from "./executors/context.js";
import {
  createTurnDetectorState,
  runFeedTurnDetector,
  runStartTurnDetector,
} from "./executors/turn-detector.js";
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
  /** Gives the mic frames to the runtime. The detector gets each frame that belongs to an open turn. */
  readonly mic: (first: number, last: number) => void;
  /** A speech start at a frame. The runtime takes the pre-roll from 5 frames (100 ms) before it. */
  readonly speechStart: (turnId: number, startSeq: number, origin?: "listening" | "playback") => void;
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
  const ring = new PreRollRing();
  let startSeq = 0;
  let captureOrigin = "listening";
  const state = createTurnDetectorState();
  state.controller = controller;
  const ctx = {
    turnDetectorState: state,
    getState: () => ({ captureOrigin }),
    getLastSpeechStartSeq: () => startSeq,
    burstPrerollFrom: (seq: number) => ring.burstFrom(seq),
    getMicFrame: (seq: number) => ring.getFrame(seq),
  } as unknown as RuntimeExecutorContext;
  return {
    controller,
    scored,
    errors,
    mic: (first, last) => {
      for (const seq of range(first, last)) {
        ring.push(seq, frame(seq));
        runFeedTurnDetector(ctx, seq);
      }
    },
    speechStart: (turnId, seq, origin = "listening") => {
      startSeq = seq;
      captureOrigin = origin;
      runStartTurnDetector(ctx, turnId);
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe("TurnDetectorController with a Smart Turn session", () => {
  it("a second speech start of the same turn keeps the earlier audio, with no repeated frame and no gap", async () => {
    const { controller, mic, speechStart, scored, errors } = await setup();
    mic(1, 5);
    speechStart(1, 6);
    mic(6, 20);
    controller.onSpeechEnd();
    // The user speaks again in the same turn. The pre-roll has the frames 16 to 20 again.
    mic(21, 22);
    speechStart(1, 21);
    mic(23, 25);
    controller.onSilentWindow(32);
    await settle();

    expect(scored).toHaveLength(1);
    expect(frameNumbers(scored[0]!)).toEqual(range(1, 25));
    expect(errors).toEqual([]);
  });

  it("the frames between the speech end and the pre-roll of the next speech are not in the audio", async () => {
    const { controller, mic, speechStart, scored, errors } = await setup();
    mic(1, 5);
    speechStart(1, 6);
    mic(6, 20);
    controller.onSpeechEnd();
    mic(21, 72);
    speechStart(1, 60);
    mic(73, 75);
    controller.onSilentWindow(32);
    await settle();

    expect(frameNumbers(scored[0]!)).toEqual([...range(1, 20), ...range(55, 75)]);
    expect(errors).toEqual([]);
  });

  it("a speech start of a playback capture clears the earlier audio, because it can be the echo of the agent", async () => {
    const { controller, mic, speechStart, scored, errors } = await setup();
    mic(1, 5);
    speechStart(3, 6, "playback");
    mic(6, 20);
    controller.onSpeechEnd();
    // The pre-roll of the caller has the frames 18 to 20 of the first part again.
    mic(21, 34);
    speechStart(3, 23, "playback");
    mic(35, 37);
    controller.onSilentWindow(32);
    await settle();

    expect(frameNumbers(scored[0]!)).toEqual(range(18, 37));
    expect(errors).toEqual([]);
  });

  it("a speech start of a different turn gives the model only the frames of the new turn, with its full pre-roll", async () => {
    const { controller, mic, speechStart, scored, errors } = await setup();
    mic(1, 5);
    speechStart(1, 6);
    mic(6, 20);
    controller.onSpeechEnd();
    // The pre-roll of turn 2 has the frames 18 to 20 of turn 1.
    mic(21, 34);
    speechStart(2, 23);
    mic(35, 37);
    controller.onSilentWindow(32);
    await settle();

    expect(scored).toHaveLength(1);
    expect(frameNumbers(scored[0]!)).toEqual(range(18, 37));
    expect(errors).toEqual([]);
  });

  it("a second speech start of the same turn keeps the last 8 s of a full ring", async () => {
    const { controller, mic, speechStart, scored, errors } = await setup();
    mic(1, 5);
    speechStart(1, 6);
    // 450 frames are 9 s, so the ring of 8 s (400 frames) is full and its start has moved.
    mic(6, 450);
    controller.onSilentWindow(32);
    await settle();
    expect(frameNumbers(scored[0]!)).toEqual(range(51, 450));

    controller.onVoicedWindow();
    controller.onSpeechEnd();
    mic(451, 455);
    speechStart(1, 445);
    mic(456, 456);
    controller.onSilentWindow(32);
    await settle();

    expect(scored).toHaveLength(2);
    expect(frameNumbers(scored[1]!)).toEqual(range(57, 456));
    expect(errors).toEqual([]);
  });
});
