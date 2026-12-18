import type { SessionState } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import {
  faceForState,
  OrbCharacter,
  SLEEP_AFTER_SECONDS,
  VISEMES,
  type Pose,
} from "./orb-character.js";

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
    // The narrowest mouth shape ("e") opens 0.45 of the full open; 1.15 x 0.8 x 0.45 = 0.41.
    expect(last(loud).mouthOpen).toBeGreaterThan(0.38);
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
      run(new OrbCharacter(seeded(seed)), "IDLE", 15, { motion })
        .poses.map((p, i) => (p.hopY > 0 ? i : -1))
        .filter((i) => i >= 0);
    // An action is a hop with p = 0.34, so one seed can have none; most seeds have some.
    const seeds = [7, 8, 9, 10, 11, 12];
    const runs = seeds.map((seed) => hopFrames(seed, 1));
    expect(runs.filter((frames) => frames.length > 0).length).toBeGreaterThanOrEqual(4);
    const firstHops = new Set(runs.filter((f) => f.length > 0).map((f) => f[0]));
    expect(firstHops.size).toBeGreaterThan(1);
    for (const seed of seeds) {
      expect(hopFrames(seed, 0)).toEqual([]);
    }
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

  it("a drag stretches the jelly toward the pointer, and it snaps back past the centre", () => {
    const character = new OrbCharacter(seeded(12));
    const start = run(character, "IDLE", 0.5, { motion: 1 });
    character.grab(0.2, 0, start.end);
    character.drag(1.2, 0.3, start.end);
    const held = run(character, "IDLE", 0.6, { from: start.end });
    expect(last(held).pullX).toBeGreaterThan(0.3);
    expect(last(held).pullY).toBeGreaterThan(0.05);
    // Surprised while held: wide eyes and an open mouth.
    expect(last(held).eyeOpen).toBeGreaterThan(1.1);
    expect(last(held).mouthOpen).toBeGreaterThan(0.3);
    character.release(held.end);
    const after = run(character, "IDLE", 1.5, { from: held.end });
    expect(after.poses[0]!.kick).toBeGreaterThan(0);
    // The spring overshoots: the jelly passes the centre to the other side.
    expect(Math.min(...after.poses.map((p) => p.pullX))).toBeLessThan(-0.02);
    expect(Math.abs(last(after).pullX)).toBeLessThan(0.05);
  });

  it("a drag never stretches past the limit", () => {
    const character = new OrbCharacter(seeded(13));
    character.grab(0, 0, 0);
    character.drag(50, -50, 0);
    const r = run(character, "IDLE", 2);
    for (const p of r.poses) {
      expect(Math.hypot(p.pullX, p.pullY)).toBeLessThan(0.6);
    }
  });

  it("a poke dents the jelly where it hits", () => {
    const character = new OrbCharacter(seeded(14));
    character.poke(1, 0, 0.5, -0.3);
    const r = run(character, "IDLE", 0.5);
    expect(r.poses[0]!.dentX).toBeCloseTo(0.5, 6);
    expect(r.poses[0]!.dentY).toBeCloseTo(-0.3, 6);
    expect(r.poses[0]!.dentAge).toBeLessThan(0.05);
    expect(last(r).dentAge).toBeGreaterThan(0.4);
  });

  it("SPEAKING uses more than one mouth shape", () => {
    const character = new OrbCharacter(seeded(15));
    const r = run(character, "SPEAKING", 6, { level: (t) => (t % 0.35 < 0.18 ? 0.9 : 0.05) });
    const widths = new Set(
      r.poses.filter((p) => p.mouthOpen > 0.4).map((p) => Math.round(p.mouthWidth * 4)),
    );
    expect(widths.size).toBeGreaterThan(1);
    expect(VISEMES.length).toBeGreaterThan(2);
  });

  it("falls asleep with no interaction, and a pointer move wakes it", () => {
    const character = new OrbCharacter(seeded(16));
    const asleep = run(character, "IDLE", SLEEP_AFTER_SECONDS + 3);
    expect(character.isSleeping).toBe(true);
    expect(last(asleep).eyeOpen).toBeLessThan(0.3);
    character.setPointer(0.5, 0.5, asleep.end);
    const awake = run(character, "IDLE", 0.4, { from: asleep.end });
    expect(character.isSleeping).toBe(false);
    expect(Math.max(...awake.poses.map((p) => p.eyeOpen))).toBeGreaterThan(1.1);
  });

  it("does not fall asleep in a call", () => {
    const character = new OrbCharacter(seeded(17));
    run(character, "LISTENING", SLEEP_AFTER_SECONDS + 3);
    expect(character.isSleeping).toBe(false);
  });

  it("a hover on a start button makes it excited and bouncy", () => {
    const calm = run(new OrbCharacter(seeded(18)), "IDLE", 3, { motion: 1 });
    const character = new OrbCharacter(seeded(18));
    character.setExcited(true, 0);
    const excited = run(character, "IDLE", 3, { motion: 1 });
    const airborne = (r: Run): number => r.poses.filter((p) => p.hopY > 0).length;
    expect(airborne(excited)).toBeGreaterThan(airborne(calm));
    expect(mean(excited, (p) => p.smile)).toBeGreaterThan(0.8);
  });

  it("THINKING shows the dots; the rings go in while listening and out while speaking", () => {
    const thinking = run(new OrbCharacter(seeded(19)), "THINKING", 1);
    expect(last(thinking).dots).toBeGreaterThan(0.9);
    expect(last(run(new OrbCharacter(seeded(19)), "IDLE", 1)).dots).toBeLessThan(0.01);
    expect(last(run(new OrbCharacter(seeded(19)), "LISTENING", 1)).ringDir).toBe(1);
    const speaking = run(new OrbCharacter(seeded(19)), "SPEAKING", 1, { level: 0.5 });
    expect(last(speaking).ringDir).toBe(-1);
    expect(last(speaking).rings).toBeGreaterThan(0.2);
  });

  it("a fast pointer pass close to the orb makes it flinch", () => {
    const character = new OrbCharacter(seeded(20));
    const before = run(character, "IDLE", 0.5, { motion: 1 });
    const t0 = before.end;
    character.setPointer(-0.6, 0, t0);
    character.setPointer(0.6, 0, t0 + 0.05);
    const after = run(character, "IDLE", 0.3, { from: t0 + 0.05, motion: 1 });
    expect(Math.min(...after.poses.map((p) => p.blink))).toBeLessThan(0.5);
    expect(Math.min(...after.poses.map((p) => p.stretch))).toBeLessThan(-0.02);
  });
});
