// Locked verifier test of run 20261227-0447-resumeweb, subtask S1.
// It tests the pause interface of PlaybackRingBuffer: pauseTurn, resumeTurn, isPaused, the boolean result of push
// and renderQuantum in a pause. Do not change this file.
import { describe, expect, it } from "vitest";
import { PlaybackRingBuffer, RING_CAPACITY_SAMPLES } from "./jitter-buffer.js";

const QUANTUM = 128;

function ramp(count: number, offset = 0): Float32Array {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = (offset + i + 1) / 100_000;
  }
  return out;
}

function fill(count: number, value: number): Float32Array {
  const out = new Float32Array(count);
  out.fill(value);
  return out;
}

describe("PlaybackRingBuffer pause (verifier S1)", () => {
  it("pauseTurn returns true only for the active turn, and isPaused follows it", () => {
    const ring = new PlaybackRingBuffer(4800, 200);
    expect(ring.isPaused()).toBe(false);
    expect(ring.pauseTurn(1)).toBe(false);
    expect(ring.isPaused()).toBe(false);

    ring.push(1, ramp(1000));
    expect(ring.pauseTurn(2)).toBe(false);
    expect(ring.isPaused()).toBe(false);

    expect(ring.pauseTurn(1)).toBe(true);
    expect(ring.isPaused()).toBe(true);
    // A second pause of the same turn also returns true.
    expect(ring.pauseTurn(1)).toBe(true);
    expect(ring.isPaused()).toBe(true);
  });

  it("resumeTurn returns false when the ring is not paused or is paused for a different turn", () => {
    const ring = new PlaybackRingBuffer(4800, 200);
    ring.push(1, ramp(1000));
    expect(ring.resumeTurn(1)).toBe(false);

    expect(ring.pauseTurn(1)).toBe(true);
    expect(ring.resumeTurn(2)).toBe(false);
    expect(ring.isPaused()).toBe(true);

    expect(ring.resumeTurn(1)).toBe(true);
    expect(ring.isPaused()).toBe(false);
    expect(ring.resumeTurn(1)).toBe(false);
  });

  it("renders silence during the pause and does not count played samples, underruns or buffered changes", () => {
    const ring = new PlaybackRingBuffer(4800, 200);
    const out = new Float32Array(QUANTUM);
    ring.push(1, ramp(1000));
    expect(ring.renderQuantum(out)).toBe(QUANTUM);
    expect(ring.renderQuantum(out)).toBe(QUANTUM);
    const before = ring.getStats();
    expect(before).toEqual({
      turnId: 1,
      bufferedSamples: 1000 - 2 * QUANTUM,
      playedSamples: 2 * QUANTUM,
      underruns: 0,
      overflows: 0,
    });

    expect(ring.pauseTurn(1)).toBe(true);
    for (let i = 0; i < 5; i += 1) {
      out.fill(0.5);
      expect(ring.renderQuantum(out)).toBe(0);
      expect(out.every((v) => v === 0)).toBe(true);
      expect(ring.getPlayedSamples(1)).toBe(2 * QUANTUM);
    }
    expect(ring.getStats()).toEqual(before);
  });

  it("continues at the first unplayed sample after resumeTurn", () => {
    const ring = new PlaybackRingBuffer(4800, 200);
    const source = ramp(1000);
    const out = new Float32Array(QUANTUM);
    ring.push(1, source);
    const k = 3;
    for (let i = 0; i < k; i += 1) {
      expect(ring.renderQuantum(out)).toBe(QUANTUM);
    }
    expect(out[QUANTUM - 1]).toBe(source[k * QUANTUM - 1]);

    expect(ring.pauseTurn(1)).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      expect(ring.renderQuantum(out)).toBe(0);
    }
    expect(ring.resumeTurn(1)).toBe(true);

    // No new pre-buffer wait after the resume: the next quantum plays at once.
    expect(ring.renderQuantum(out)).toBe(QUANTUM);
    expect(out[0]).toBe(source[k * QUANTUM]);
    expect(out[QUANTUM - 1]).toBe(source[(k + 1) * QUANTUM - 1]);
    expect(ring.getPlayedSamples(1)).toBe((k + 1) * QUANTUM);
  });

  it("keeps audio that arrives in the pause and plays it after the unplayed audio", () => {
    const ring = new PlaybackRingBuffer(4800, 200);
    const first = ramp(600);
    const second = ramp(400, 600);
    const out = new Float32Array(QUANTUM);
    ring.push(1, first);
    expect(ring.renderQuantum(out)).toBe(QUANTUM);

    expect(ring.pauseTurn(1)).toBe(true);
    expect(ring.push(1, second)).toBe(true);
    expect(ring.getStats().bufferedSamples).toBe(600 - QUANTUM + 400);
    expect(ring.renderQuantum(out)).toBe(0);

    expect(ring.resumeTurn(1)).toBe(true);
    const played: number[] = [];
    while (ring.getStats().bufferedSamples > 0) {
      const n = ring.renderQuantum(out);
      for (let i = 0; i < n; i += 1) {
        played.push(out[i]!);
      }
      if (n === 0) {
        break;
      }
    }
    const expected = [...first.subarray(QUANTUM), ...second];
    expect(played).toEqual(expected);
  });

  it("refuses a push in the pause above the upper bound of the ring capacity, with no change", () => {
    const capacity = 1000;
    const ring = new PlaybackRingBuffer(capacity, 200);
    const source = ramp(600);
    const out = new Float32Array(QUANTUM);
    ring.push(1, source);
    expect(ring.renderQuantum(out)).toBe(QUANTUM);
    expect(ring.pauseTurn(1)).toBe(true);

    // 472 buffered + 528 = 1000 = capacity: it fits.
    expect(ring.push(1, fill(528, 0.25))).toBe(true);
    const full = ring.getStats();
    expect(full.bufferedSamples).toBe(capacity);
    expect(full.overflows).toBe(0);

    // One more sample does not fit: refused, no sample stored, no overflow counted.
    expect(ring.push(1, fill(1, 0.9))).toBe(false);
    expect(ring.push(1, fill(capacity + 10, 0.9))).toBe(false);
    expect(ring.getStats()).toEqual(full);
    expect(ring.isPaused()).toBe(true);

    expect(ring.resumeTurn(1)).toBe(true);
    expect(ring.renderQuantum(out)).toBe(QUANTUM);
    expect(out[0]).toBe(source[QUANTUM]);
  });

  it("uses RING_CAPACITY_SAMPLES (48000 samples, 2000 ms) as the default upper bound in the pause", () => {
    const ring = new PlaybackRingBuffer();
    expect(RING_CAPACITY_SAMPLES).toBe(48000);
    ring.push(1, fill(2000, 0.1));
    expect(ring.pauseTurn(1)).toBe(true);
    expect(ring.push(1, fill(RING_CAPACITY_SAMPLES - 2000, 0.2))).toBe(true);
    expect(ring.getStats().bufferedSamples).toBe(RING_CAPACITY_SAMPLES);
    expect(ring.push(1, fill(480, 0.3))).toBe(false);
    expect(ring.getStats().bufferedSamples).toBe(RING_CAPACITY_SAMPLES);
  });

  it("keeps the overflow behaviour of today when the ring is not paused (push returns true)", () => {
    const ring = new PlaybackRingBuffer(1000, 200);
    expect(ring.push(1, fill(700, 0.1))).toBe(true);
    expect(ring.push(1, fill(500, 0.8))).toBe(true);
    expect(ring.getStats()).toMatchObject({ bufferedSamples: 1000, overflows: 1 });
    expect(ring.push(1, fill(1200, 0.4))).toBe(true);
    expect(ring.getStats()).toMatchObject({ bufferedSamples: 1000, overflows: 2 });
  });

  it("interruptTurn in the pause gives the played samples, removes the kept audio and stops the pause", () => {
    const ring = new PlaybackRingBuffer(4800, 200);
    const out = new Float32Array(QUANTUM);
    ring.push(1, ramp(1000));
    expect(ring.renderQuantum(out)).toBe(QUANTUM);
    expect(ring.renderQuantum(out)).toBe(QUANTUM);
    expect(ring.pauseTurn(1)).toBe(true);
    expect(ring.push(1, ramp(500))).toBe(true);
    expect(ring.renderQuantum(out)).toBe(0);

    expect(ring.interruptTurn(1)).toBe(2 * QUANTUM);
    expect(ring.isPaused()).toBe(false);
    expect(ring.getStats().bufferedSamples).toBe(0);
    expect(ring.renderQuantum(out)).toBe(0);
    expect(out.every((v) => v === 0)).toBe(true);
  });

  it("flushTurn, clearRing and a push of a different turn stop the pause", () => {
    const out = new Float32Array(QUANTUM);

    const a = new PlaybackRingBuffer(4800, 200);
    a.push(1, ramp(1000));
    expect(a.pauseTurn(1)).toBe(true);
    a.flushTurn(2);
    expect(a.isPaused()).toBe(false);

    const b = new PlaybackRingBuffer(4800, 200);
    b.push(1, ramp(1000));
    expect(b.pauseTurn(1)).toBe(true);
    b.clearRing();
    expect(b.isPaused()).toBe(false);

    const c = new PlaybackRingBuffer(4800, 200);
    c.push(1, ramp(1000));
    expect(c.pauseTurn(1)).toBe(true);
    const next = fill(400, -0.3);
    expect(c.push(2, next)).toBe(true);
    expect(c.isPaused()).toBe(false);
    expect(c.renderQuantum(out)).toBe(QUANTUM);
    expect(out[0]).toBe(next[0]);
    expect(c.getPlayedSamples(2)).toBe(QUANTUM);
  });

  it("does not pause for a turn that is not active, and the next renderQuantum consumes samples as today", () => {
    const ring = new PlaybackRingBuffer(4800, 200);
    const source = ramp(1000);
    const out = new Float32Array(QUANTUM);
    ring.push(1, source);
    expect(ring.pauseTurn(7)).toBe(false);
    expect(ring.renderQuantum(out)).toBe(QUANTUM);
    expect(out[0]).toBe(source[0]);
    expect(ring.getPlayedSamples(1)).toBe(QUANTUM);
  });
});
