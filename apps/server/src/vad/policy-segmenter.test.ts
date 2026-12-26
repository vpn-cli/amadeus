import { describe, expect, it } from "vitest";
import type { VadSegmentEvent, VadSession } from "../adapters/types.js";
import {
  NO_TURN_SCORE,
  PolicyVadSegmenter,
  type TurnScoreSource,
} from "./policy-segmenter.js";
import { DEFAULT_TURN_POLICY_CONFIG, type TurnPolicyConfig } from "./turn-policy.js";

// Locked test of the verifier (run 20261226-1012-turnrt, subtask S2).
// PolicyVadSegmenter applies decideEndOfTurn at each silent window, with scripted probabilities.

/** Policy P: a complete score waits 256 ms, an incomplete score waits 1024 ms. */
const POLICY_P: TurnPolicyConfig = {
  endSilenceMs: 550,
  completeThreshold: 0.7,
  completeSilenceMs: 256,
  incompleteThreshold: 0.3,
  incompleteSilenceMs: 1024,
};

function repeat(value: number, count: number): number[] {
  return Array.from({ length: count }, () => value);
}

/** Script S: 5 x 0, 20 x 0.9, then 0. */
const SCRIPT_S: readonly number[] = [...repeat(0, 5), ...repeat(0.9, 20)];
const FRAMES_S = 136;
/** Script R: 5 x 0, 20 x 0.9, 25 x 0, 10 x 0.9, then 0. */
const SCRIPT_R: readonly number[] = [
  ...repeat(0, 5),
  ...repeat(0.9, 20),
  ...repeat(0, 25),
  ...repeat(0.9, 10),
];
const FRAMES_R = 192;

interface ScriptedSession extends VadSession {
  readonly calls: number;
  readonly closeCalls: number;
  readonly resetCalls: number;
}

/** An inline VadSession: one script value for each probability call, then 0. */
function scriptedSession(script: readonly number[]): ScriptedSession {
  let calls = 0;
  let closeCalls = 0;
  let resetCalls = 0;
  return {
    get calls() {
      return calls;
    },
    get closeCalls() {
      return closeCalls;
    },
    get resetCalls() {
      return resetCalls;
    },
    probability(window512: Float32Array): Promise<number> {
      expect(window512).toHaveLength(512);
      const value = script[calls] ?? 0;
      calls += 1;
      return Promise.resolve(value);
    },
    reset(): void {
      resetCalls += 1;
    },
    async close(): Promise<void> {
      closeCalls += 1;
    },
  };
}

interface RecordingSource extends TurnScoreSource {
  readonly log: string[];
  readonly silent: number[];
}

/** A source that records each call. score(silentArgs) gives the score of the next window. */
function recordingSource(score: (silentArgs: readonly number[]) => number | null): RecordingSource {
  const log: string[] = [];
  const silent: number[] = [];
  return {
    log,
    silent,
    currentScore: () => score(silent),
    onSilentWindow(silenceMs: number): void {
      log.push("silent");
      silent.push(silenceMs);
    },
    onVoicedWindow(): void {
      log.push("voiced");
    },
    onSpeechEnd(): void {
      log.push("end");
    },
  };
}

function fixedScore(value: number | null): RecordingSource {
  return recordingSource(() => value);
}

async function feed(
  segmenter: PolicyVadSegmenter,
  frames: number,
): Promise<VadSegmentEvent[]> {
  const events: VadSegmentEvent[] = [];
  for (let seq = 0; seq < frames; seq += 1) {
    events.push(...(await segmenter.feedFrame(new Uint8Array(640), seq)));
  }
  return events;
}

async function runScript(
  script: readonly number[],
  frames: number,
  policy: TurnPolicyConfig,
  scoreSource: TurnScoreSource,
): Promise<{ events: VadSegmentEvent[]; session: ScriptedSession }> {
  const session = scriptedSession(script);
  const segmenter = new PolicyVadSegmenter({ vadSession: session, policy, scoreSource });
  const events = await feed(segmenter, frames);
  return { events, session };
}

/** Counts of the source calls in sequence: for example [["voiced", 13], ["silent", 17], ["end", 1]]. */
function runsOf(log: readonly string[]): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const entry of log) {
    const last = out[out.length - 1];
    if (last && last[0] === entry) {
      last[1] += 1;
    } else {
      out.push([entry, 1]);
    }
  }
  return out;
}

function multiplesOf32(count: number): number[] {
  return Array.from({ length: count }, (_, i) => 32 * (i + 1));
}

const CONFIRM_S = { type: "speech_confirm", seq: 20, startSeq: 8 } as const;

describe("PolicyVadSegmenter with scripted probabilities", () => {
  it("script S, policy P: the score selects the wait (null 576, 1 gives 256, 0.5 gives 576, 0 gives 1024)", async () => {
    const cases: Array<[number | null, { seq: number; t0Seq: number; vadEndMs: number }]> = [
      [null, { seq: 68, t0Seq: 39, vadEndMs: 576 }],
      [1, { seq: 52, t0Seq: 39, vadEndMs: 256 }],
      [0.5, { seq: 68, t0Seq: 39, vadEndMs: 576 }],
      [0, { seq: 91, t0Seq: 39, vadEndMs: 1024 }],
    ];
    for (const [score, end] of cases) {
      const { events, session } = await runScript(SCRIPT_S, FRAMES_S, POLICY_P, fixedScore(score));
      expect(events).toEqual([CONFIRM_S, { type: "speech_end", ...end }]);
      // One probability call for each window of 512 samples: 136 frames x 320 / 512 = 85.
      expect(session.calls).toBe(85);
    }
  });

  it("a score that is not a finite number from 0 to 1 counts as no score", async () => {
    for (const score of [Number.NaN, 2, -1]) {
      const { events } = await runScript(SCRIPT_S, FRAMES_S, POLICY_P, fixedScore(score));
      expect(events).toEqual([
        CONFIRM_S,
        { type: "speech_end", seq: 68, t0Seq: 39, vadEndMs: 576 },
      ]);
    }
  });

  it("script S, policy P: the source gets the voiced windows, the silent windows with their silence time, and the end", async () => {
    const none = fixedScore(null);
    await runScript(SCRIPT_S, FRAMES_S, POLICY_P, none);
    expect(runsOf(none.log)).toEqual([
      ["voiced", 13],
      ["silent", 17],
      ["end", 1],
    ]);
    expect(none.silent).toEqual(multiplesOf32(17));
    expect(none.silent[none.silent.length - 1]).toBe(544);

    const complete = fixedScore(1);
    await runScript(SCRIPT_S, FRAMES_S, POLICY_P, complete);
    expect(runsOf(complete.log)).toEqual([
      ["voiced", 13],
      ["silent", 7],
      ["end", 1],
    ]);
    expect(complete.silent).toEqual(multiplesOf32(7));

    const incomplete = fixedScore(0);
    await runScript(SCRIPT_S, FRAMES_S, POLICY_P, incomplete);
    expect(runsOf(incomplete.log)).toEqual([
      ["voiced", 13],
      ["silent", 31],
      ["end", 1],
    ]);
    expect(incomplete.silent).toEqual(multiplesOf32(31));
  });

  it("script R, policy P: no score gives 2 segments; an incomplete score keeps 1 segment over the pause", async () => {
    const none = await runScript(SCRIPT_R, FRAMES_R, POLICY_P, fixedScore(null));
    expect(none.events).toEqual([
      { type: "speech_confirm", seq: 20, startSeq: 8 },
      { type: "speech_end", seq: 68, t0Seq: 39, vadEndMs: 576 },
      { type: "speech_confirm", seq: 92, startSeq: 80 },
      { type: "speech_end", seq: 124, t0Seq: 95, vadEndMs: 576 },
    ]);

    const incomplete = await runScript(SCRIPT_R, FRAMES_R, POLICY_P, fixedScore(0));
    expect(incomplete.events).toEqual([
      { type: "speech_confirm", seq: 20, startSeq: 8 },
      { type: "speech_end", seq: 147, t0Seq: 95, vadEndMs: 1024 },
    ]);
  });

  it("DEFAULT_TURN_POLICY_CONFIG with NO_TURN_SCORE gives the events of the fixed wait", async () => {
    const withDefault = await runScript(SCRIPT_R, FRAMES_R, DEFAULT_TURN_POLICY_CONFIG, NO_TURN_SCORE);
    const withNull = await runScript(SCRIPT_R, FRAMES_R, POLICY_P, fixedScore(null));
    expect(withDefault.events).toEqual(withNull.events);
    expect(withDefault.events).toHaveLength(4);
    expect(NO_TURN_SCORE.currentScore()).toBeNull();
  });

  it("the score is read again at each window", async () => {
    // null until the source got onSilentWindow(288), then 1.
    const source = recordingSource((silent) => (silent.includes(288) ? 1 : null));
    const { events } = await runScript(SCRIPT_S, FRAMES_S, POLICY_P, source);
    expect(events).toEqual([
      CONFIRM_S,
      { type: "speech_end", seq: 55, t0Seq: 39, vadEndMs: 320 },
    ]);
  });

  it("rejects an invalid policy, a bad frame size, and gives [] after close", async () => {
    expect(
      () =>
        new PolicyVadSegmenter({
          vadSession: scriptedSession([]),
          policy: { ...POLICY_P, completeSilenceMs: 600 },
          scoreSource: NO_TURN_SCORE,
        }),
    ).toThrow(RangeError);

    const session = scriptedSession(SCRIPT_S);
    const segmenter = new PolicyVadSegmenter({ vadSession: session, policy: POLICY_P, scoreSource: NO_TURN_SCORE });
    await expect(segmenter.feedFrame(new Uint8Array(639), 0)).rejects.toMatchObject({
      stage: "vad",
      code: "bad_frame_size",
      retryable: false,
    });

    await segmenter.close();
    expect(session.closeCalls).toBe(1);
    await expect(segmenter.feedFrame(new Uint8Array(640), 1)).resolves.toEqual([]);
  });

  it("reset() resets the VAD session and tells the source that the speech ended", async () => {
    const session = scriptedSession(SCRIPT_S);
    const source = fixedScore(null);
    const segmenter = new PolicyVadSegmenter({ vadSession: session, policy: POLICY_P, scoreSource: source });
    // 40 frames: 25 windows, the segmenter is in the speaking state.
    await feed(segmenter, 40);
    segmenter.reset();
    expect(session.resetCalls).toBe(1);
    expect(source.log[source.log.length - 1]).toBe("end");
    await segmenter.close();
  });
});
