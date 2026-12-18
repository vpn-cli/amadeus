import type { SessionState } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import { faceForState, OrbCharacter, type Pose } from "./orb-character.js";

/** A small seeded generator (mulberry32), so each run is the same. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DT = 1 / 60;

interface Run {
  readonly poses: Pose[];
  readonly end: number;
}

/** Runs the character at 60 fps from `from` for `seconds`. */
function run(
  character: OrbCharacter,
  state: SessionState,
  seconds: number,
  options: { level?: number | ((t: number) => number); motion?: number; from?: number } = {},
): Run {
  const poses: Pose[] = [];
  const from = options.from ?? 0;
  const frames = Math.round(seconds / DT);
  let t = from;
  for (let i = 0; i < frames; i += 1) {
    t = from + i * DT;
    const level = typeof options.level === "function" ? options.level(t) : (options.level ?? 0);
    poses.push(character.update({ state, level, motion: options.motion ?? 1 }, t, DT));
  }
  return { poses, end: t + DT };
}

const last = (r: Run): Pose => r.poses[r.poses.length - 1]!;
const mean = (r: Run, pick: (p: Pose) => number): number =>
  r.poses.reduce((sum, p) => sum + pick(p), 0) / r.poses.length;

describe("faceForState", () => {
  it("LISTENING has wider eyes and higher brows than IDLE", () => {
    const idle = faceForState("IDLE", 0, 1);
    const listening = faceForState("LISTENING", 0, 1);
    expect(listening.eyeOpen).toBeGreaterThan(idle.eyeOpen + 0.15);
    expect(listening.browL).toBeGreaterThan(idle.browL + 0.5);
    expect(listening.browR).toBeGreaterThan(idle.browR + 0.5);
  });

  it("THINKING is asymmetric: one brow up and the mouth to the side", () => {
    const left = faceForState("THINKING", 0, -1);
    const right = faceForState("THINKING", 0, 1);
    expect(left.browL).toBeGreaterThan(left.browR);
    expect(right.browR).toBeGreaterThan(right.browL);
    expect(Math.sign(right.mouthX)).toBe(1);
    expect(Math.sign(left.mouthX)).toBe(-1);
  });

  it("the mouth follows the agent voice only in SPEAKING", () => {
    expect(faceForState("SPEAKING", 0.6, 1).mouthOpen).toBeGreaterThan(0.6);
    expect(faceForState("SPEAKING", 0, 1).mouthOpen).toBe(0);
    for (const state of ["IDLE", "THINKING", "ENDED"] as const) {
      expect(faceForState(state, 1, 1).mouthOpen).toBe(0);
    }
  });
});

describe("OrbCharacter", () => {
  it("LISTENING looks different from IDLE: wide eyes, brows up, rings on", () => {
    const idle = run(new OrbCharacter(seeded(1)), "IDLE", 3);
    const listening = run(new OrbCharacter(seeded(1)), "LISTENING", 3);
    const settledIdle = { poses: idle.poses.slice(120) } as Run;
    const settledListening = { poses: listening.poses.slice(120) } as Run;
    expect(mean(settledListening, (p) => p.eyeOpen)).toBeGreaterThan(mean(settledIdle, (p) => p.eyeOpen) + 0.1);
    expect(mean(settledListening, (p) => p.browL)).toBeGreaterThan(0.5);
    expect(mean(settledListening, (p) => p.rings)).toBeGreaterThan(0.2);
    expect(mean(settledIdle, (p) => p.rings)).toBe(0);
  });

  it("LISTENING nods on the syllables of the user", () => {
    const quiet = run(new OrbCharacter(seeded(2)), "LISTENING", 4, { level: 0 });
    // Syllables: the level jumps up for 0.15 s every 0.4 s.
    const talking = run(new OrbCharacter(seeded(2)), "LISTENING", 4, {
      level: (t) => (t % 0.4 < 0.15 ? 0.8 : 0.1),
    });
    const range = (r: Run): number => {
      const nods = r.poses.slice(60).map((p) => p.nod);
      return Math.max(...nods) - Math.min(...nods);
    };
    expect(range(talking)).toBeGreaterThan(range(quiet) + 0.05);
    expect(mean(talking, (p) => p.rings)).toBeGreaterThan(mean(quiet, (p) => p.rings));
  });

  it("SPEAKING opens the mouth with the agent level", () => {
    const loud = run(new OrbCharacter(seeded(3)), "SPEAKING", 1, { level: 0.8 });
    const silent = run(new OrbCharacter(seeded(3)), "SPEAKING", 1, { level: 0 });
    expect(last(loud).mouthOpen).toBeGreaterThan(0.6);
    expect(last(silent).mouthOpen).toBeLessThan(0.05);
  });

  it("THINKING looks up", () => {
    const thinking = run(new OrbCharacter(seeded(4)), "THINKING", 3);
    expect(mean({ poses: thinking.poses.slice(30) } as Run, (p) => p.gazeY)).toBeGreaterThan(0.3);
  });

  it("blinks at random times, not on a fixed period", () => {
    const blinkStarts = (seed: number): number[] => {
      const r = run(new OrbCharacter(seeded(seed)), "IDLE", 20);
      const starts: number[] = [];
      r.poses.forEach((p, i) => {
        const before = r.poses[i - 1];
        if (p.blink < 1 && (!before || before.blink >= 1)) {
          starts.push(i * DT);
        }
      });
      return starts;
    };
    const a = blinkStarts(5);
    const b = blinkStarts(6);
    expect(a.length).toBeGreaterThanOrEqual(3);
    const gaps = a.slice(1).map((s, i) => s - a[i]!);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeGreaterThan(0.5);
    expect(a).not.toEqual(b);
  });

  it("idle hops come at random times, and never with reduced motion", () => {
    const hopFrames = (seed: number, motion: number): number[] =>
      run(new OrbCharacter(seeded(seed)), "IDLE", 30, { motion })
        .poses.map((p, i) => (p.hopY > 0 ? i : -1))
        .filter((i) => i >= 0);
    const a = hopFrames(7, 1);
    const b = hopFrames(8, 1);
    expect(a.length).toBeGreaterThan(0);
    expect(a).not.toEqual(b);
    expect(hopFrames(7, 0)).toEqual([]);
  });

  it("a poke gives a hop, a kick and a happy face", () => {
    const character = new OrbCharacter(seeded(9));
    const before = run(character, "IDLE", 1, { motion: 0 });
    character.poke(1, before.end);
    const after = run(character, "IDLE", 0.6, { motion: 0, from: before.end });
    expect(after.poses[0]!.kick).toBeGreaterThan(0);
    expect(Math.max(...after.poses.map((p) => p.hopY))).toBeGreaterThan(0.05);
    expect(Math.max(...after.poses.map((p) => p.squint))).toBeGreaterThan(0.5);
  });

  it("the eyes follow the pointer", () => {
    const character = new OrbCharacter(seeded(10));
    character.setPointer(-1, 0.8, 0);
    const r = run(character, "IDLE", 0.5, { motion: 0 });
    expect(last(r).gazeX).toBeLessThan(-0.8);
    expect(last(r).gazeY).toBeGreaterThan(0.6);
  });

  it("the pose stays finite and in range over a long run with all states", () => {
    const character = new OrbCharacter(seeded(11));
    let from = 0;
    for (const state of ["IDLE", "LISTENING", "THINKING", "SPEAKING", "ENDED"] as const) {
      const r = run(character, state, 8, { from, level: (t) => 0.5 + 0.5 * Math.sin(t * 9) });
      from = r.end;
      for (const p of r.poses) {
        for (const value of Object.values(p)) {
          expect(Number.isFinite(value)).toBe(true);
        }
        expect(p.blink).toBeGreaterThanOrEqual(0);
        expect(p.blink).toBeLessThanOrEqual(1);
        expect(Math.abs(p.tilt)).toBeLessThan(0.8);
        expect(Math.abs(p.stretch)).toBeLessThan(0.4);
      }
    }
  });
});
