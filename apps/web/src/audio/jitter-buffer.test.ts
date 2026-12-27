// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  PREBUFFER_SAMPLES,
  PlaybackRingBuffer,
  PlaybackStreamGate,
  RING_CAPACITY_SAMPLES,
} from "./jitter-buffer.js";

function makeSamples(count: number, fillValue: number): Float32Array {
  const out = new Float32Array(count);
  out.fill(fillValue);
  return out;
}

describe("PlaybackStreamGate (F2 no-reorder & F3 turn flush)", () => {
  it("plays in-order frames on the echo audio_start -> frames path without flushing mid-turn", () => {
    const gate = new PlaybackStreamGate();

    const start = gate.onAudioStart(1, 0);
    expect(start).toEqual({ action: "flush", turnId: 1 });

    const f0 = gate.onAudioFrame(1, 0, makeSamples(480, 0.1));
    const f1 = gate.onAudioFrame(1, 1, makeSamples(480, 0.2));
    expect(f0).toMatchObject({ action: "play", turnId: 1, flushed: false, gap: 0 });
    expect(f1).toMatchObject({ action: "play", turnId: 1, flushed: false, gap: 0 });

    // Second audio_start on the same turn_id (e.g. ack -> reply) must not flush.
    const sameTurnStart = gate.onAudioStart(1, 2);
    expect(sameTurnStart).toEqual({ action: "keep", turnId: 1 });

    const f2 = gate.onAudioFrame(1, 2, makeSamples(480, 0.3));
    expect(f2).toMatchObject({ action: "play", turnId: 1, flushed: false, gap: 0 });
    expect(gate.getCounters()).toMatchObject({
      activeTurnId: 1,
      nextSeq: 3,
      framesAccepted: 3,
      duplicates: 0,
      seqGaps: 0,
      flushes: 1,
    });
  });

  it("drops seq < nextSeq as duplicate and plays seq > nextSeq immediately while counting gaps", () => {
    const gate = new PlaybackStreamGate();
    gate.onAudioStart(1, 0);

    expect(gate.onAudioFrame(1, 0, makeSamples(480, 0.1))).toMatchObject({
      action: "play",
      gap: 0,
    });
    // seq 0 repeated -> duplicate drop
    expect(gate.onAudioFrame(1, 0, makeSamples(480, 0.9))).toMatchObject({
      action: "drop_duplicate",
      flushed: false,
    });
    // seq 3 arrives next (seq 1 and 2 skipped) -> gap=2, play at once, nextSeq=4
    expect(gate.onAudioFrame(1, 3, makeSamples(480, 0.4))).toMatchObject({
      action: "play",
      gap: 2,
      flushed: false,
    });
    // Late seq 2 arrives after seq 3 -> dropped as duplicate, never reordered
    expect(gate.onAudioFrame(1, 2, makeSamples(480, 0.2))).toMatchObject({
      action: "drop_duplicate",
      flushed: false,
    });

    expect(gate.getCounters()).toMatchObject({
      nextSeq: 4,
      framesAccepted: 2,
      duplicates: 2,
      seqGaps: 2,
    });
  });

  it("flushes when a new turn_id arrives in a binary frame header before audio_start", () => {
    const gate = new PlaybackStreamGate();
    gate.onAudioStart(1, 0);
    gate.onAudioFrame(1, 0, makeSamples(480, 0.1));

    // Turn 2 frame arrives before audio_start(2)
    const f2 = gate.onAudioFrame(2, 0, makeSamples(480, 0.5));
    expect(f2).toMatchObject({ action: "play", turnId: 2, flushed: true, gap: 0 });

    // Following audio_start(2) does not flush again
    expect(gate.onAudioStart(2, 1)).toEqual({ action: "keep", turnId: 2 });

    // Stale turn 1 frame is dropped
    expect(gate.onAudioFrame(1, 1, makeSamples(480, 0.1))).toEqual({
      action: "drop_stale",
      turnId: 1,
    });
  });

  it("drops frames and audio_start for interrupted turns", () => {
    const gate = new PlaybackStreamGate();
    gate.onAudioStart(3, 0);
    gate.markInterrupted(3);

    expect(gate.onAudioFrame(3, 0, makeSamples(480, 0.2))).toEqual({
      action: "drop_stale",
      turnId: 3,
    });
    expect(gate.onAudioStart(3, 0)).toEqual({
      action: "drop_stale",
      turnId: 3,
    });
  });
});

describe("PlaybackRingBuffer (60 ms pre-buffer, per-turn playedSamples, overflow drop)", () => {
  it("has default 2,000 ms capacity and 60 ms pre-buffer constants", () => {
    expect(RING_CAPACITY_SAMPLES).toBe(48000);
    expect(PREBUFFER_SAMPLES).toBe(1440);
  });

  it("waits for 60 ms pre-buffer before rendering and tracks playedSamples per turn_id", () => {
    const ring = new PlaybackRingBuffer(4800, 1440);
    const out = new Float32Array(128);

    // 960 samples (< 1440) -> outputs silence while pre-buffering
    ring.push(1, makeSamples(960, 0.5));
    expect(ring.renderQuantum(out)).toBe(0);
    expect(out[0]).toBe(0);
    expect(ring.getStats().underruns).toBe(0);

    // Push 480 more -> 1440 samples -> primed and renders
    ring.push(1, makeSamples(480, 0.5));
    expect(ring.renderQuantum(out)).toBe(128);
    expect(out[0]).toBe(0.5);
    expect(ring.getPlayedSamples(1)).toBe(128);
    expect(ring.getStats()).toMatchObject({
      turnId: 1,
      playedSamples: 128,
      bufferedSamples: 1440 - 128,
      underruns: 0,
    });

    // Turn 2 flushes turn 1 buffer immediately and tracks turn 2 separately
    ring.push(2, makeSamples(1440, -0.25));
    expect(ring.renderQuantum(out)).toBe(128);
    expect(out[0]).toBe(-0.25);
    expect(ring.getPlayedSamples(1)).toBe(128);
    expect(ring.getPlayedSamples(2)).toBe(128);
    expect(ring.getStats().turnId).toBe(2);
  });

  it("drops oldest samples and counts overflows when ring capacity is exceeded (F4)", () => {
    const ring = new PlaybackRingBuffer(1000, 200);
    ring.push(1, makeSamples(700, 0.1));
    ring.push(1, makeSamples(500, 0.8)); // 1200 > 1000 -> drops oldest 200 (0.1)

    expect(ring.getStats()).toMatchObject({
      bufferedSamples: 1000,
      overflows: 1,
    });

    // First 500 samples remaining are 0.1, next 500 are 0.8
    const chunk = new Float32Array(500);
    ring.renderQuantum(chunk);
    expect(chunk[0]).toBeCloseTo(0.1, 6);
    expect(chunk[499]).toBeCloseTo(0.1, 6);

    ring.renderQuantum(chunk);
    expect(chunk[0]).toBeCloseTo(0.8, 6);
    expect(chunk[499]).toBeCloseTo(0.8, 6);
  });

  it("counts underruns when primed ring runs dry", () => {
    const ring = new PlaybackRingBuffer(1000, 100);
    ring.push(1, makeSamples(150, 0.3));
    const out = new Float32Array(128);

    expect(ring.renderQuantum(out)).toBe(128);
    expect(ring.getStats().underruns).toBe(0);

    // Only 22 samples left -> partial render + underrun
    expect(ring.renderQuantum(out)).toBe(22);
    expect(out[21]).toBeCloseTo(0.3, 6);
    expect(out[22]).toBe(0);
    expect(ring.getStats().underruns).toBe(1);
    expect(ring.getPlayedSamples(1)).toBe(150);
  });

  it("drains a short turn below prebuffer threshold once drainTurn is called", () => {
    const ring = new PlaybackRingBuffer(4800, 1440);
    ring.push(1, makeSamples(256, 0.4));
    const out = new Float32Array(128);

    // Before drainTurn, short turn waits for 1440 samples.
    expect(ring.renderQuantum(out)).toBe(0);

    // Once drainTurn is called, remaining samples play out cleanly.
    ring.drainTurn(1);
    expect(ring.isDrainedTurn(1)).toBe(true);
    expect(ring.renderQuantum(out)).toBe(128);
    expect(ring.renderQuantum(out)).toBe(128);
    expect(ring.getPlayedSamples(1)).toBe(256);
    expect(ring.getStats().bufferedSamples).toBe(0);
  });

  it("clears buffered audio on interruptTurn, returns exact playedSamples, and keeps next turn working", () => {
    const ring = new PlaybackRingBuffer(4800, 200);
    const out = new Float32Array(128);

    ring.push(1, makeSamples(1000, 0.4));
    expect(ring.renderQuantum(out)).toBe(128);
    expect(ring.renderQuantum(out)).toBe(128);

    const played = ring.interruptTurn(1);
    expect(played).toBe(256);
    expect(ring.getStats()).toMatchObject({
      turnId: null,
      bufferedSamples: 0,
      playedSamples: 0,
    });
    expect(ring.renderQuantum(out)).toBe(0);
    expect(out.every((v) => v === 0)).toBe(true);

    // Subsequent turn still primes and renders cleanly.
    ring.push(2, makeSamples(300, -0.3));
    expect(ring.renderQuantum(out)).toBe(128);
    expect(out[0]).toBeCloseTo(-0.3, 6);
    expect(ring.getPlayedSamples(2)).toBe(128);
  });

  it("accumulates playedSamples across ack and reply segments for the same turn_id without resetting", () => {
    const gate = new PlaybackStreamGate();
    const ring = new PlaybackRingBuffer(48000, 1440);
    const out = new Float32Array(128);

    // Ack clip (746 ms = 17904 samples) starts at seq 0 -> flushes into turn 1.
    expect(gate.onAudioStart(1, 0)).toEqual({ action: "flush", turnId: 1 });
    ring.flushTurn(1);
    ring.push(1, makeSamples(17904, 0.2));
    for (let i = 0; i < 140; i += 1) {
      ring.renderQuantum(out);
    }
    expect(ring.getPlayedSamples(1)).toBe(17904);

    // Reply starts on the same turn_id -> gate returns "keep" (no flush) and playedSamples continues.
    expect(gate.onAudioStart(1, 38)).toEqual({ action: "keep", turnId: 1 });
    ring.push(1, makeSamples(6000, 0.4));
    for (let i = 0; i < 39; i += 1) {
      ring.renderQuantum(out);
    }
    expect(ring.interruptTurn(1)).toBe(17904 + 39 * 128); // 746 ms + 208 ms = 954 ms
  });

  it("does not count an underrun when a drained turn ends on a partial quantum, but keeps counting ack-to-reply gaps", () => {
    const ring = new PlaybackRingBuffer(48000, 1440);
    const out = new Float32Array(128);

    // Turn 1: 480 samples (non-128-aligned) drained at agent_audio_end -> 0 underruns.
    ring.push(1, makeSamples(480, 0.25));
    ring.drainTurn(1);
    for (let i = 0; i < 4; i += 1) {
      ring.renderQuantum(out);
    }
    expect(ring.getPlayedSamples(1)).toBe(480);
    expect(ring.getStats().underruns).toBe(0);

    // Turn 2: ack clip (17904 samples) runs dry before reply arrives (not drained) -> 1 underrun.
    ring.push(2, makeSamples(17904, 0.2));
    for (let i = 0; i < 140; i += 1) {
      ring.renderQuantum(out);
    }
    expect(ring.getPlayedSamples(2)).toBe(17904);
    expect(ring.getStats().underruns).toBe(1);
  });
});

function makeRamp(count: number): Float32Array {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = (i + 1) / 10_000;
  }
  return out;
}

describe("PlaybackRingBuffer pause and resume (two-stage barge-in)", () => {
  it("renders zeros in the pause and continues at the first unplayed sample after resume", () => {
    const ring = new PlaybackRingBuffer(4800, 256);
    const source = makeRamp(2000);
    const out = new Float32Array(128);
    ring.push(1, source);

    const k = 4;
    for (let i = 0; i < k; i += 1) {
      expect(ring.renderQuantum(out)).toBe(128);
    }
    expect(out[127]).toBe(source[k * 128 - 1]);

    expect(ring.pauseTurn(1)).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      out.fill(0.7);
      expect(ring.renderQuantum(out)).toBe(0);
      expect(out.every((v) => v === 0)).toBe(true);
    }

    expect(ring.resumeTurn(1)).toBe(true);
    expect(ring.renderQuantum(out)).toBe(128);
    expect(out[0]).toBe(source[k * 128]);
    expect(out[127]).toBe(source[(k + 1) * 128 - 1]);
  });

  it("does not count played samples or underruns during the pause", () => {
    const ring = new PlaybackRingBuffer(4800, 256);
    const out = new Float32Array(128);
    ring.push(1, makeRamp(600));
    expect(ring.renderQuantum(out)).toBe(128);
    expect(ring.renderQuantum(out)).toBe(128);

    expect(ring.pauseTurn(1)).toBe(true);
    const playedBefore = ring.getPlayedSamples(1);
    const underrunsBefore = ring.getStats().underruns;
    expect(playedBefore).toBe(256);
    expect(underrunsBefore).toBe(0);

    // 20 quanta is more than the 344 buffered samples: without the pause this would underrun.
    for (let i = 0; i < 20; i += 1) {
      ring.renderQuantum(out);
      expect(ring.getPlayedSamples(1)).toBe(playedBefore);
    }
    expect(ring.getPlayedSamples(1)).toBe(playedBefore);
    expect(ring.getStats().underruns).toBe(underrunsBefore);
    expect(ring.getStats().bufferedSamples).toBe(600 - 256);
  });

  it("keeps pushes in the pause up to the upper bound of the ring capacity and refuses the push that does not fit", () => {
    const capacity = 1200;
    const ring = new PlaybackRingBuffer(capacity, 256);
    const source = makeRamp(500);
    const out = new Float32Array(128);
    ring.push(1, source);
    expect(ring.renderQuantum(out)).toBe(128);
    expect(ring.renderQuantum(out)).toBe(128);
    expect(ring.pauseTurn(1)).toBe(true);

    // 244 buffered. Push 240-sample frames until the ring is full.
    const frame = makeSamples(240, -0.5);
    let accepted = 0;
    while (ring.getStats().bufferedSamples + frame.length <= capacity) {
      expect(ring.push(1, frame)).toBe(true);
      accepted += 1;
    }
    expect(accepted).toBe(3);
    const bufferedBefore = ring.getStats().bufferedSamples;
    expect(bufferedBefore).toBe(244 + 3 * 240);

    expect(ring.push(1, frame)).toBe(false);
    expect(ring.getStats().bufferedSamples).toBe(bufferedBefore);
    expect(ring.getStats().overflows).toBe(0);
    expect(ring.isPaused()).toBe(true);

    expect(ring.resumeTurn(1)).toBe(true);
    expect(ring.renderQuantum(out)).toBe(128);
    expect(out[0]).toBe(source[256]);
  });

  it("interruptTurn in the pause gives the played samples of the pause and removes the kept audio", () => {
    const ring = new PlaybackRingBuffer(4800, 256);
    const out = new Float32Array(128);
    ring.push(1, makeRamp(1000));
    expect(ring.renderQuantum(out)).toBe(128);
    expect(ring.renderQuantum(out)).toBe(128);
    expect(ring.pauseTurn(1)).toBe(true);
    expect(ring.push(1, makeSamples(480, 0.3))).toBe(true);
    expect(ring.renderQuantum(out)).toBe(0);

    expect(ring.interruptTurn(1)).toBe(256);
    expect(ring.getStats().bufferedSamples).toBe(0);
    expect(ring.isPaused()).toBe(false);
  });

  it("does not pause when pauseTurn gets a turn that is not active", () => {
    const ring = new PlaybackRingBuffer(4800, 256);
    const source = makeRamp(1000);
    const out = new Float32Array(128);
    ring.push(1, source);

    expect(ring.pauseTurn(9)).toBe(false);
    expect(ring.isPaused()).toBe(false);
    expect(ring.renderQuantum(out)).toBe(128);
    expect(out[0]).toBe(source[0]);
    expect(out[127]).toBe(source[127]);
    expect(ring.getPlayedSamples(1)).toBe(128);
  });
});
