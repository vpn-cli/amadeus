// @vitest-environment node
import type { SessionState } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import {
  EYE_BEATS,
  faceForState,
  OrbCharacter,
  PUPIL_MAX,
  PUPIL_MIN,
  SLEEP_AFTER_SECONDS,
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
const range = (values: number[]): number => Math.max(...values) - Math.min(...values);

describe("faceForState", () => {
  it("LISTENING has wider eyes and larger pupils than IDLE, and the pupils grow with the voice", () => {
    const idle = faceForState("IDLE", 0, 1);
    const listening = faceForState("LISTENING", 0, 1);
    expect(listening.eyeOpen).toBeGreaterThan(idle.eyeOpen + 0.15);
    expect(listening.pupilSize).toBeGreaterThan(idle.pupilSize + 0.05);
    expect(faceForState("LISTENING", 1, 1).pupilSize).toBeGreaterThan(listening.pupilSize + 0.05);
  });

  it("THINKING is asymmetric: one eye a little lower than the other, small pupils", () => {
    const left = faceForState("THINKING", 0, -1);
    const right = faceForState("THINKING", 0, 1);
    expect(left.lidL).toBeGreaterThan(left.lidR + 0.1);
    expect(right.lidR).toBeGreaterThan(right.lidL + 0.1);
    expect(left.pupilSize).toBeLessThan(faceForState("IDLE", 0, 1).pupilSize - 0.05);
  });

  it("the eyes smile with the agent voice only in SPEAKING", () => {
    expect(faceForState("SPEAKING", 0.6, 1).squint).toBeGreaterThan(
      faceForState("SPEAKING", 0, 1).squint + 0.12,
    );
    for (const state of ["IDLE", "THINKING", "ENDED"] as const) {
      expect(faceForState(state, 1, 1).squint).toBe(faceForState(state, 0, 1).squint);
    }
  });
});

describe("OrbCharacter", () => {
  it("LISTENING looks different from IDLE: wide eyes, large pupils, rings on", () => {
    const idle = run(new OrbCharacter(seeded(1)), "IDLE", 3);
    const listening = run(new OrbCharacter(seeded(1)), "LISTENING", 3);
    const settledIdle = { poses: idle.poses.slice(120) } as Run;
    const settledListening = { poses: listening.poses.slice(120) } as Run;
    expect(mean(settledListening, (p) => p.eyeOpen)).toBeGreaterThan(mean(settledIdle, (p) => p.eyeOpen) + 0.1);
    expect(mean(settledListening, (p) => p.pupilSize)).toBeGreaterThan(
      mean(settledIdle, (p) => p.pupilSize) + 0.05,
    );
    expect(mean(settledListening, (p) => p.rings)).toBeGreaterThan(0.2);
    expect(mean(settledIdle, (p) => p.rings)).toBe(0);
  });

  it("LISTENING nods on the syllables of the user", () => {
    const quiet = run(new OrbCharacter(seeded(2)), "LISTENING", 4, { level: 0 });
    // Syllables: the level jumps up for 0.15 s every 0.4 s.
    const talking = run(new OrbCharacter(seeded(2)), "LISTENING", 4, {
      level: (t) => (t % 0.4 < 0.15 ? 0.8 : 0.1),
    });
    const nodRange = (r: Run): number => range(r.poses.slice(60).map((p) => p.nod));
    expect(nodRange(talking)).toBeGreaterThan(nodRange(quiet) + 0.05);
    expect(mean(talking, (p) => p.rings)).toBeGreaterThan(mean(quiet, (p) => p.rings));
  });

  it("SPEAKING smiles with the eyes on the agent level", () => {
    const loud = run(new OrbCharacter(seeded(3)), "SPEAKING", 1, { level: 0.8 });
    const silent = run(new OrbCharacter(seeded(3)), "SPEAKING", 1, { level: 0 });
    // The base squint is 0.12 + 0.28 x level: 0.34 at 0.8 and 0.12 in silence.
    expect(last(loud).squint).toBeGreaterThan(last(silent).squint + 0.15);
    expect(last(silent).squint).toBeLessThan(0.2);
  });

  it("THINKING looks up with small pupils and one eye lower", () => {
    const thinking = run(new OrbCharacter(seeded(4)), "THINKING", 3);
    const settled = { poses: thinking.poses.slice(30) } as Run;
    expect(mean(settled, (p) => p.gazeY)).toBeGreaterThan(0.3);
    expect(mean(settled, (p) => p.pupilSize)).toBeLessThan(0.44);
    expect(mean(settled, (p) => Math.abs(p.lidL - p.lidR))).toBeGreaterThan(0.08);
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

  it("a poke gives a hop with wide eyes, a kick, and happy eyes after the landing", () => {
    const character = new OrbCharacter(seeded(9));
    const before = run(character, "IDLE", 1, { motion: 0 });
    character.poke(1, before.end);
    const after = run(character, "IDLE", 1.2, { motion: 0, from: before.end });
    expect(after.poses[0]!.kick).toBeGreaterThan(0);
    const airborne = after.poses.filter((p) => p.hopY > 0.05);
    expect(airborne.length).toBeGreaterThan(0);
    // In the air the eyes stay open, so the loose pupils show.
    expect(Math.max(...airborne.map((p) => p.squint))).toBeLessThan(0.1);
    expect(Math.min(...airborne.map((p) => p.eyeOpen))).toBeGreaterThan(1.02);
    // After the landing: happy eyes.
    const lastAir = after.poses.lastIndexOf(airborne[airborne.length - 1]!);
    expect(Math.max(...after.poses.slice(lastAir).map((p) => p.squint))).toBeGreaterThan(0.5);
  });

  it("the eyes and the pupils follow the pointer", () => {
    const character = new OrbCharacter(seeded(10));
    character.setPointer(-1, 0.8, 0);
    const r = run(character, "IDLE", 0.5, { motion: 0 });
    expect(last(r).gazeX).toBeLessThan(-0.8);
    expect(last(r).gazeY).toBeGreaterThan(0.6);
    expect(last(r).pupilLX).toBeLessThan(-0.5);
    expect(last(r).pupilRX).toBeLessThan(-0.5);
    expect(last(r).pupilLY).toBeGreaterThan(0.35);
    expect(last(r).pupilRY).toBeGreaterThan(0.35);
  });

  it("the pose stays finite and in range over a long run with all states", () => {
    const character = new OrbCharacter(seeded(11));
    const inUnit = (v: number): boolean => v >= 0 && v <= 1;
    // One expect for the whole run: about 2400 frames x 50 checks as expect calls
    // took seconds. A failure lists each bad frame and check.
    const problems: string[] = [];
    let from = 0;
    for (const state of ["IDLE", "LISTENING", "THINKING", "SPEAKING", "ENDED"] as const) {
      const r = run(character, state, 8, { from, level: (t) => 0.5 + 0.5 * Math.sin(t * 9) });
      from = r.end;
      r.poses.forEach((p, i) => {
        const checks: Record<string, boolean> = {
          finite: Object.values(p).every((value) => Number.isFinite(value)),
          blink: inUnit(p.blink),
          squint: inUnit(p.squint),
          lids: inUnit(p.lidL) && inUnit(p.lidR),
          pupilSize: p.pupilSize >= PUPIL_MIN && p.pupilSize <= PUPIL_MAX,
          pupilL: Math.hypot(p.pupilLX, p.pupilLY) <= 1 + 1e-9,
          pupilR: Math.hypot(p.pupilRX, p.pupilRY) <= 1 + 1e-9,
          tilt: Math.abs(p.tilt) < 0.8,
          stretch: Math.abs(p.stretch) < 0.4,
        };
        for (const [name, ok] of Object.entries(checks)) {
          if (!ok) {
            problems.push(`${state} frame ${i}: ${name}`);
          }
        }
      });
    }
    expect(problems).toEqual([]);
  });

  it("a drag stretches the jelly toward the pointer, and it snaps back past the centre", () => {
    const character = new OrbCharacter(seeded(12));
    const start = run(character, "IDLE", 0.5, { motion: 1 });
    character.grab(0.2, 0, start.end);
    character.drag(1.2, 0.3, start.end);
    const held = run(character, "IDLE", 0.6, { from: start.end });
    expect(last(held).pullX).toBeGreaterThan(0.3);
    expect(last(held).pullY).toBeGreaterThan(0.05);
    // Surprised while held: wide eyes and small pupils.
    expect(last(held).eyeOpen).toBeGreaterThan(1.1);
    expect(last(held).pupilSize).toBeLessThan(0.42);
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

  it("SPEAKING gives more than one kind of eye beat on the syllables", () => {
    const syllables = (t: number): number => (t % 0.35 < 0.18 ? 0.9 : 0.05);
    const talking = run(new OrbCharacter(seeded(15)), "SPEAKING", 6, { level: syllables });
    // The same loudness with no syllables: one onset at the start, then no beats.
    const steady = run(new OrbCharacter(seeded(15)), "SPEAKING", 6, { level: 0.9 });
    const after = (r: Run): Pose[] => r.poses.slice(60);
    // Smile beats crinkle the eyes more than the voice alone.
    expect(Math.max(...after(talking).map((p) => p.squint))).toBeGreaterThan(
      Math.max(...after(steady).map((p) => p.squint)) + 0.08,
    );
    // Wide beats open the eyes past their normal size.
    expect(Math.max(...after(talking).map((p) => p.eyeOpen))).toBeGreaterThan(1.05);
    expect(Math.max(...after(steady).map((p) => p.eyeOpen))).toBeLessThan(1.02);
    // Glances move the gaze to the side.
    expect(range(after(talking).map((p) => p.gazeX))).toBeGreaterThan(0.4);
    expect(EYE_BEATS.length).toBeGreaterThan(2);
  });

  // A constant rng picks the same beat every time: index floor(r x count).
  const syllables = (t: number): number => (t % 0.35 < 0.18 ? 0.9 : 0.05);
  const speak = (rng: () => number, level: (t: number) => number, pointer = false): Pose[] => {
    const character = new OrbCharacter(rng);
    const poses: Pose[] = [];
    for (let i = 0; i < 360; i += 1) {
      const t = i * DT;
      if (pointer) {
        character.setPointer(0, 0, t);
      }
      poses.push(character.update({ state: "SPEAKING", level: level(t), motion: 0.8 }, t, DT));
    }
    return poses.slice(60);
  };

  it("a glance beat moves the gaze to the side, but not while the pointer holds the gaze", () => {
    const glance = (): number => 0.6;
    expect(EYE_BEATS[Math.floor(0.6 * EYE_BEATS.length)]).toBe("glance");
    expect(Math.max(...speak(glance, syllables).map((p) => p.gazeX))).toBeGreaterThan(0.4);
    expect(Math.max(...speak(glance, () => 0.9).map((p) => Math.abs(p.gazeX)))).toBeLessThan(0.1);
    // With the pointer on the centre, another beat comes in place of the glance.
    const followed = speak(glance, syllables, true);
    expect(Math.max(...followed.map((p) => Math.abs(p.gazeX)))).toBeLessThan(0.1);
    expect(Math.max(...followed.map((p) => p.eyeOpen))).toBeGreaterThan(1.1);
  });

  it("a bounce beat throws the pupils up", () => {
    const bounce = (): number => 0.8;
    expect(EYE_BEATS[Math.floor(0.8 * EYE_BEATS.length)]).toBe("bounce");
    const pupilY = (poses: Pose[]): number[] => poses.map((p) => (p.pupilLY + p.pupilRY) / 2);
    expect(Math.max(...pupilY(speak(bounce, syllables)))).toBeGreaterThan(
      Math.max(...pupilY(speak(bounce, () => 0.9))) + 0.08,
    );
  });

  it("a widen beat opens the eyes and stops the smile", () => {
    const widen = (): number => 0.3;
    expect(EYE_BEATS[Math.floor(0.3 * EYE_BEATS.length)]).toBe("widen");
    const talking = speak(widen, syllables);
    const steady = speak(widen, () => 0.9);
    expect(Math.max(...talking.map((p) => p.eyeOpen))).toBeGreaterThan(1.15);
    expect(Math.max(...steady.map((p) => p.eyeOpen))).toBeLessThan(1.05);
    expect(Math.max(...talking.map((p) => p.squint))).toBeLessThan(Math.max(...steady.map((p) => p.squint)));
  });

  it("falls asleep with no interaction, and a pointer move wakes it with popped eyes", () => {
    const character = new OrbCharacter(seeded(16));
    const asleep = run(character, "IDLE", SLEEP_AFTER_SECONDS + 3);
    expect(character.isSleeping).toBe(true);
    expect(last(asleep).eyeOpen).toBeLessThan(0.05);
    character.setPointer(0.5, 0.5, asleep.end);
    const awake = run(character, "IDLE", 0.4, { from: asleep.end });
    expect(character.isSleeping).toBe(false);
    expect(Math.max(...awake.poses.map((p) => p.eyeOpen))).toBeGreaterThan(1.1);
    expect(Math.min(...awake.poses.map((p) => p.pupilSize))).toBeLessThan(0.42);
  });

  it("does not fall asleep in a call", () => {
    const character = new OrbCharacter(seeded(17));
    run(character, "LISTENING", SLEEP_AFTER_SECONDS + 3);
    expect(character.isSleeping).toBe(false);
  });

  it("does not fall asleep while excited, so it never hops in its sleep", () => {
    const character = new OrbCharacter(seeded(31));
    character.setExcited(true, 0);
    const r = run(character, "IDLE", SLEEP_AFTER_SECONDS + 6);
    expect(character.isSleeping).toBe(false);
    // The excited hops go on.
    expect(r.poses.slice(-120).some((p) => p.hopY > 0)).toBe(true);
  });

  it("a drag stays stable when the frames are slow (0.1 s)", () => {
    const character = new OrbCharacter(seeded(32));
    character.grab(0, 0, 0);
    let maxPull = 0;
    for (let i = 0; i < 100; i += 1) {
      const t = i * 0.1;
      character.drag(i % 2 === 0 ? -1.5 : 1.5, 0.5, t);
      const p = character.update({ state: "IDLE", level: 0, motion: 1 }, t, 0.1);
      maxPull = Math.max(maxPull, Math.hypot(p.pullX, p.pullY));
    }
    expect(maxPull).toBeLessThan(0.6);
  });

  it("a frame with NaN or a long pause does not break the pose", () => {
    const character = new OrbCharacter(seeded(33));
    const problems: number[] = [];
    for (let i = 0; i < 300; i += 1) {
      const t = i * DT;
      const bad = i === 100;
      const pause = i === 200;
      const p = character.update(
        { state: "SPEAKING", level: bad ? Number.NaN : 0.5, motion: bad ? Number.NaN : 1 },
        t,
        bad ? Number.NaN : pause ? 5 : DT,
      );
      if (!Object.values(p).every((value) => Number.isFinite(value)) || Math.abs(p.stretch) >= 0.4) {
        problems.push(i);
      }
    }
    expect(problems).toEqual([]);
  });

  it("a hover on a start button gives bouncy hops and big, shiny eyes", () => {
    const calm = run(new OrbCharacter(seeded(18)), "IDLE", 3, { motion: 1 });
    const character = new OrbCharacter(seeded(18));
    character.setExcited(true, 0);
    const excited = run(character, "IDLE", 3, { motion: 1 });
    const airborne = (r: Run): number => r.poses.filter((p) => p.hopY > 0).length;
    expect(airborne(excited)).toBeGreaterThan(airborne(calm));
    expect(mean(excited, (p) => p.pupilSize)).toBeGreaterThan(mean(calm, (p) => p.pupilSize) + 0.08);
    expect(mean(excited, (p) => p.sparkle)).toBeGreaterThan(0.8);
    // Happy, a little crinkled eyes.
    expect(mean(excited, (p) => p.squint)).toBeGreaterThan(0.2);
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

  it("the googly pupils lag behind a hop, out of step, and stay still with reduced motion", () => {
    const hopPupils = (motion: number): Run => {
      const character = new OrbCharacter(seeded(21));
      // The pointer holds the gaze on the centre, so only the body moves the pupils.
      character.setPointer(0, 0, 0);
      const before = run(character, "IDLE", 0.5, { motion });
      character.poke(1, before.end);
      return run(character, "IDLE", 0.8, { motion, from: before.end });
    };
    const lively = hopPupils(1);
    const hopY = lively.poses.map((p) => p.hopY);
    expect(Math.max(...hopY)).toBeGreaterThan(0.1);
    expect(range(lively.poses.map((p) => p.pupilLY))).toBeGreaterThan(0.25);
    expect(range(lively.poses.map((p) => p.pupilRY))).toBeGreaterThan(0.25);
    // From the top of the hop to the landing the pupils float up; on the landing they drop.
    const apex = hopY.indexOf(Math.max(...hopY));
    const landing = hopY.findIndex((y, i) => i > apex && y <= 0);
    expect(landing).toBeGreaterThan(apex);
    const y = lively.poses.map((p) => (p.pupilLY + p.pupilRY) / 2);
    const air = y.slice(apex, landing);
    expect(air.reduce((sum, v) => sum + v, 0) / air.length).toBeGreaterThan(0.1);
    expect(y[landing]! - Math.min(...y.slice(landing, landing + 8))).toBeGreaterThan(0.4);
    // The two pupils are loose: they do not move together.
    expect(Math.max(...lively.poses.map((p) => Math.abs(p.pupilLY - p.pupilRY)))).toBeGreaterThan(0.03);
    const calm = hopPupils(0);
    expect(Math.max(...calm.poses.map((p) => p.hopY))).toBeGreaterThan(0.1);
    expect(range(calm.poses.map((p) => p.pupilLY))).toBeLessThan(0.02);
  });

  it("the pupils sink a little when the orb is still, as on a real googly eye", () => {
    const restY = (motion: number): number => {
      const character = new OrbCharacter(seeded(22));
      const poses: Pose[] = [];
      for (let i = 0; i < 180; i += 1) {
        const t = i * DT;
        character.setPointer(0, 0, t);
        poses.push(character.update({ state: "IDLE", level: 0, motion }, t, DT));
      }
      const tail = poses.slice(120);
      expect(tail.every((p) => p.hopY === 0)).toBe(true);
      return tail.reduce((sum, p) => sum + p.pupilLY + p.pupilRY, 0) / (2 * tail.length);
    };
    expect(restY(1)).toBeLessThan(-0.05);
    expect(Math.abs(restY(0))).toBeLessThan(0.01);
  });

  it("a hard shake rolls the pupils to the rim, but never out of the eye", () => {
    const character = new OrbCharacter(seeded(22));
    character.grab(0, 0, 0);
    const poses: Pose[] = [];
    for (let i = 0; i < 120; i += 1) {
      const t = i * DT;
      // A drag that jumps from side to side every 0.1 s.
      const side = Math.floor(t / 0.1) % 2 === 0 ? 1 : -1;
      character.drag(1.5 * side, 0.8 * side, t);
      poses.push(character.update({ state: "IDLE", level: 0, motion: 1 }, t, DT));
    }
    const reach = poses.map((p) => Math.max(Math.hypot(p.pupilLX, p.pupilLY), Math.hypot(p.pupilRX, p.pupilRY)));
    expect(Math.max(...reach)).toBeGreaterThan(0.95);
    expect(Math.max(...reach)).toBeLessThanOrEqual(1 + 1e-9);
  });
});
