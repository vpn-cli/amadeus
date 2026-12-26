import { describe, expect, it } from "vitest";
import {
  VadHysteresisSegmenter,
  type SegmenterEvent,
  type SpeechEndEvent,
} from "./segmenter.js";

// Locked test of the verifier (run 20261226-1012-turnrt, subtask S1).
// The optional second input of push: a caller decides the end of a silence at each silent window.

function repeat(value: number, count: number): number[] {
  return Array.from({ length: count }, () => value);
}

/** Script S: 5 x 0, then 20 x 0.9, then 60 x 0. */
const SCRIPT_S: readonly number[] = [...repeat(0, 5), ...repeat(0.9, 20), ...repeat(0, 60)];

/** Script R: 5 x 0, 20 x 0.9, 25 x 0, 10 x 0.9, 60 x 0. */
const SCRIPT_R: readonly number[] = [
  ...repeat(0, 5),
  ...repeat(0.9, 20),
  ...repeat(0, 25),
  ...repeat(0.9, 10),
  ...repeat(0, 60),
];

interface Run {
  readonly pushEvents: SegmenterEvent[];
  readonly flushEvents: SegmenterEvent[];
  readonly deciderArgs: number[];
}

function run(script: readonly number[], decider?: (ms: number) => boolean): Run {
  const segmenter = new VadHysteresisSegmenter();
  const pushEvents: SegmenterEvent[] = [];
  const deciderArgs: number[] = [];
  const recording =
    decider === undefined
      ? undefined
      : (ms: number): boolean => {
          deciderArgs.push(ms);
          return decider(ms);
        };
  for (const p of script) {
    const callsBefore = deciderArgs.length;
    pushEvents.push(...(recording === undefined ? segmenter.push(p) : segmenter.push(p, recording)));
    // R2: a maximum of 1 call in one push.
    expect(deciderArgs.length - callsBefore).toBeLessThanOrEqual(1);
  }
  return { pushEvents, flushEvents: segmenter.flush(), deciderArgs };
}

function ends(events: readonly SegmenterEvent[]): SpeechEndEvent[] {
  return events.filter((e): e is SpeechEndEvent => e.type === "speech_end");
}

function endTimes(e: SpeechEndEvent): { reason: string; endMs: number; decidedAtMs: number; vadEndMs: number } {
  return { reason: e.reason, endMs: e.endMs, decidedAtMs: e.decidedAtMs, vadEndMs: e.vadEndMs };
}

describe("VadHysteresisSegmenter.push with an end-of-silence decider", () => {
  it("script S with (ms) => ms >= 256 ends at 256 ms of silence after 8 decider calls", () => {
    const r = run(SCRIPT_S, (ms) => ms >= 256);
    const all = ends([...r.pushEvents, ...r.flushEvents]);
    expect(all.map(endTimes)).toEqual([
      { reason: "silence", endMs: 800, decidedAtMs: 1056, vadEndMs: 256 },
    ]);
    expect(r.deciderArgs).toEqual([32, 64, 96, 128, 160, 192, 224, 256]);
  });

  it("script S with (ms) => ms >= 1024 ends at 1024 ms; with no decider it ends at 576 ms", () => {
    const long = run(SCRIPT_S, (ms) => ms >= 1024);
    expect(ends([...long.pushEvents, ...long.flushEvents]).map(endTimes)).toEqual([
      { reason: "silence", endMs: 800, decidedAtMs: 1824, vadEndMs: 1024 },
    ]);
    expect(long.deciderArgs).toHaveLength(32);
    expect(long.deciderArgs).toEqual(Array.from({ length: 32 }, (_, i) => 32 * (i + 1)));

    const fixed = run(SCRIPT_S);
    expect(ends([...fixed.pushEvents, ...fixed.flushEvents]).map(endTimes)).toEqual([
      { reason: "silence", endMs: 800, decidedAtMs: 1376, vadEndMs: 576 },
    ]);
  });

  it("script R: speech in the wait continues the segment with a long wait; the fixed wait gives 2 segments", () => {
    const long = run(SCRIPT_R, (ms) => ms >= 1024);
    expect(ends([...long.pushEvents, ...long.flushEvents]).map(endTimes)).toEqual([
      { reason: "silence", endMs: 1920, decidedAtMs: 2944, vadEndMs: 1024 },
    ]);
    expect(long.pushEvents.filter((e) => e.type === "speech_start")).toHaveLength(1);

    const fixed = run(SCRIPT_R);
    expect(ends([...fixed.pushEvents, ...fixed.flushEvents]).map(endTimes)).toEqual([
      { reason: "silence", endMs: 800, decidedAtMs: 1376, vadEndMs: 576 },
      { reason: "silence", endMs: 1920, decidedAtMs: 2496, vadEndMs: 576 },
    ]);
  });

  it("a decider that always gives false: no silence end, 60 calls; the max_duration rule stays", () => {
    const never = run(SCRIPT_S, () => false);
    expect(ends(never.pushEvents)).toEqual([]);
    expect(never.deciderArgs).toHaveLength(60);

    const longSilence = [...repeat(0, 5), ...repeat(0.9, 20), ...repeat(0, 1000)];
    const max = run(longSilence, () => false);
    const maxEnds = ends(max.pushEvents);
    expect(maxEnds).toHaveLength(1);
    expect(maxEnds[0]!.reason).toBe("max_duration");
  });

  it("a script of 0 only gives 0 decider calls", () => {
    const r = run(repeat(0, 200), () => true);
    expect(r.deciderArgs).toEqual([]);
    expect(r.pushEvents).toEqual([]);
  });

  it("silenceMs is 0 in idle and pending, 0 after a voiced window, then 32, 64, 96, and 0 after the speech_end", () => {
    const segmenter = new VadHysteresisSegmenter();
    expect(segmenter.state).toBe("idle");
    expect(segmenter.silenceMs).toBe(0);

    segmenter.push(0);
    expect(segmenter.state).toBe("idle");
    expect(segmenter.silenceMs).toBe(0);

    segmenter.push(0.9);
    expect(segmenter.state).toBe("pending");
    expect(segmenter.silenceMs).toBe(0);

    // A silent window in the pending state: silenceMs stays 0.
    segmenter.push(0);
    expect(segmenter.state).toBe("pending");
    expect(segmenter.silenceMs).toBe(0);

    for (let i = 0; i < 8 && segmenter.state !== "speaking"; i += 1) {
      segmenter.push(0.9);
      if (segmenter.state === "pending") {
        expect(segmenter.silenceMs).toBe(0);
      }
    }
    expect(segmenter.state).toBe("speaking");
    expect(segmenter.silenceMs).toBe(0);

    const values: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      segmenter.push(0, () => false);
      values.push(segmenter.silenceMs);
    }
    expect(values).toEqual([32, 64, 96]);

    segmenter.push(0.9, () => false);
    expect(segmenter.state).toBe("speaking");
    expect(segmenter.silenceMs).toBe(0);

    segmenter.push(0, () => false);
    expect(segmenter.silenceMs).toBe(32);

    const events = segmenter.push(0, () => true);
    expect(ends(events).map((e) => e.reason)).toEqual(["silence"]);
    expect(ends(events)[0]!.vadEndMs).toBe(64);
    expect(segmenter.state).toBe("idle");
    expect(segmenter.silenceMs).toBe(0);
  });

  it("with no decider, silenceMs counts the silent windows of the speaking state in the same way", () => {
    const segmenter = new VadHysteresisSegmenter();
    for (const p of [...repeat(0, 5), ...repeat(0.9, 20)]) {
      segmenter.push(p);
    }
    expect(segmenter.state).toBe("speaking");
    const values: number[] = [];
    for (let i = 0; i < 17; i += 1) {
      expect(segmenter.push(0)).toEqual([]);
      values.push(segmenter.silenceMs);
    }
    expect(values).toEqual(Array.from({ length: 17 }, (_, i) => 32 * (i + 1)));
    expect(ends(segmenter.push(0)).map((e) => e.vadEndMs)).toEqual([576]);
    expect(segmenter.silenceMs).toBe(0);
  });
});
