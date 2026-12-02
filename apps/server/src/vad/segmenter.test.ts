import { describe, expect, it } from "vitest";
import { computePrerollStartSeq, PreRollRing } from "./preroll.js";
import {
  DEFAULT_SEGMENTER_CONFIG,
  VadHysteresisSegmenter,
  segmentProbabilities,
} from "./segmenter.js";

describe("VadHysteresisSegmenter and PreRollRing", () => {
  it("confirms speech at 256 ms (8 x 32 ms windows) and ends after 576 ms (18 windows)", () => {
    const probs = [
      0.1, 0.1, // 64 ms silence
      ...Array(10).fill(0.8), // 320 ms speech (starts at 64 ms, confirmed at 64+256=320 ms, ends at 384 ms)
      ...Array(18).fill(0.1), // 576 ms silence -> end at 384+576=960 ms
    ];
    const { segments } = segmentProbabilities(probs);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({
      startMs: 64,
      confirmedAtMs: 320,
      onsetConfirmMs: 256,
      endMs: 384,
      decidedAtMs: 960,
      vadEndMs: 576,
      endReason: "silence",
    });
  });

  it("applies onset (0.5) and offset (0.35) hysteresis", () => {
    const probs = [
      0.45, 0.45, // below onset 0.5 -> stays idle
      0.6, // triggers pending
      ...Array(7).fill(0.4), // >= 0.35 keeps pending and promotes at window 8 (256 ms)
      0.38, 0.38, // >= 0.35 stays speaking
      ...Array(18).fill(0.34), // < 0.35 ends after 576 ms
    ];
    const { segments } = segmentProbabilities(probs);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.startMs).toBe(64);
    expect(segments[0]!.endMs).toBe(384);
  });

  it("tolerates <= 96 ms (3 windows) pending dips and resets on > 96 ms dips", () => {
    // 3-window dip (96 ms) recovers and promotes
    const okDip = [
      0.7, 0.7, 0.7,
      0.1, 0.1, 0.1, // 96 ms dip
      ...Array(5).fill(0.7), // reaches 8 voiced windows = 256 ms
      ...Array(18).fill(0.1),
    ];
    expect(segmentProbabilities(okDip).segments).toHaveLength(1);

    // 4-window dip (128 ms) drops pending without confirming
    const resetDip = [
      0.7, 0.7, 0.7,
      0.1, 0.1, 0.1, 0.1, // 128 ms > 96 ms
      ...Array(5).fill(0.7), // only 160 ms < 250 ms
      ...Array(18).fill(0.1),
    ];
    expect(segmentProbabilities(resetDip).segments).toHaveLength(0);
  });

  it("drops short bursts (< 250 ms) silently", () => {
    const probs = [...Array(7).fill(0.9), ...Array(10).fill(0.1)];
    const { events, segments } = segmentProbabilities(probs);
    expect(events).toEqual([]);
    expect(segments).toEqual([]);
  });

  it("emits speech_end with reason max_duration at > 30 s", () => {
    // 30,000 ms / 32 ms = 937.5 windows -> window 938 exceeds 30,000 ms
    const probs = Array(940).fill(0.9);
    const { segments } = segmentProbabilities(probs);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.endReason).toBe("max_duration");
    expect(segments[0]!.decidedAtMs).toBeGreaterThan(
      DEFAULT_SEGMENTER_CONFIG.maxSpeechMs,
    );
  });

  it("validates configuration and probability inputs", () => {
    expect(() => new VadHysteresisSegmenter({ sampleRate: 0 })).toThrow(RangeError);
    expect(() => new VadHysteresisSegmenter({ windowSamples: -1 })).toThrow(RangeError);
    expect(() =>
      new VadHysteresisSegmenter({ onsetThreshold: 0.3, offsetThreshold: 0.5 }),
    ).toThrow(RangeError);
    expect(() => new VadHysteresisSegmenter({ maxSpeechMs: 0 })).toThrow(RangeError);

    const seg = new VadHysteresisSegmenter();
    expect(() => seg.push(Number.NaN)).toThrow(RangeError);
    seg.reset();
    expect(seg.state).toBe("idle");
    expect(seg.processedSamples).toBe(0);
  });

  it("flushes active speaking or pending state cleanly", () => {
    const seg = new VadHysteresisSegmenter();
    for (let i = 0; i < 8; i += 1) {
      seg.push(0.9);
    }
    expect(seg.state).toBe("speaking");
    const flushed = seg.flush();
    expect(flushed).toHaveLength(1);
    expect(flushed[0]).toMatchObject({ type: "speech_end", reason: "flush" });
    expect(seg.state).toBe("idle");

    seg.push(0.9);
    expect(seg.state).toBe("pending");
    expect(seg.flush()).toEqual([]);
    expect(seg.state).toBe("idle");
  });

  it("PreRollRing caches 500 ms (25 frames) and bursts from start - 100 ms", () => {
    const ring = new PreRollRing();
    for (let seq = 0; seq < 35; seq += 1) {
      const f = new Uint8Array(640);
      f[0] = seq;
      ring.push(seq, f);
    }
    expect(ring.size).toBe(25);
    expect(ring.getFrame(9)).toBeUndefined();
    expect(ring.getFrame(10)?.[0]).toBe(10);

    // startSeq = 20 -> start - 100 ms = frame 15 -> returns seq 15..34 (20 frames)
    const fromSeq = computePrerollStartSeq(20);
    expect(fromSeq).toBe(15);
    const burst = ring.burstFrom(fromSeq);
    expect(burst.map((b) => b.seq)).toEqual(
      Array.from({ length: 20 }, (_, i) => 15 + i),
    );
    expect(computePrerollStartSeq(2)).toBe(0);

    ring.clear();
    expect(ring.size).toBe(0);
  });

  it("rejects non-positive PreRollRing size", () => {
    expect(() => new PreRollRing(0)).toThrow(RangeError);
  });

  it("keeps copies so external buffer mutation does not corrupt ring frames", () => {
    const ring = new PreRollRing(4);
    const buf = new Uint8Array(640);
    buf[0] = 42;
    ring.push(1, buf);
    buf[0] = 99;
    expect(ring.getFrame(1)?.[0]).toBe(42);
  });
});
