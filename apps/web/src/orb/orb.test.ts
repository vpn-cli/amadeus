import { describe, expect, it } from "vitest";
import {
  DEFAULT_SMOOTHING,
  clamp01,
  rms,
  rmsToLevel,
  smoothLevel,
} from "./levels.js";
import {
  REDUCED_MOTION_LIMITS,
  approachParams,
  levelSourceForState,
  orbParamsForState,
  pulseGlow,
  pulseScale,
} from "./orb-params.js";

describe("levels", () => {
  it("computes RMS of samples", () => {
    expect(rms([])).toBe(0);
    expect(rms([0, 0, 0])).toBe(0);
    expect(rms([0.5, -0.5, 0.5, -0.5])).toBeCloseTo(0.5, 10);
    expect(rms(new Float32Array([1, -1]))).toBeCloseTo(1, 10);
  });

  it.each([
    [0, 0],
    [-1, 0],
    [Number.NaN, 0],
    [0.001, 0], // -60 dBFS
    [10 ** (-36 / 20), 0.5], // -36 dBFS is half way between -60 and -12
    [10 ** (-12 / 20), 1], // -12 dBFS
    [1, 1],
  ])("maps rms %s to level %s", (input, expected) => {
    expect(rmsToLevel(input)).toBeCloseTo(expected, 6);
  });

  it("rises with the attack constant and falls with the release constant", () => {
    const up = smoothLevel(0, 1, DEFAULT_SMOOTHING.attackMs);
    expect(up).toBeCloseTo(1 - Math.exp(-1), 6);
    const down = smoothLevel(1, 0, DEFAULT_SMOOTHING.releaseMs);
    expect(down).toBeCloseTo(Math.exp(-1), 6);
    const riseIn16Ms = smoothLevel(0, 1, 16);
    const fallIn16Ms = 1 - smoothLevel(1, 0, 16);
    expect(riseIn16Ms).toBeGreaterThan(fallIn16Ms);
  });

  it("keeps the previous value for a zero or invalid time step and clamps the target", () => {
    expect(smoothLevel(0.4, 1, 0)).toBe(0.4);
    expect(smoothLevel(0.4, 1, Number.NaN)).toBe(0.4);
    expect(smoothLevel(0, 5, 1e6)).toBeCloseTo(1, 6);
    expect(smoothLevel(0.2, 1, 10, { attackMs: 0, releaseMs: 0 })).toBe(1);
  });

  it("clamps to [0, 1]", () => {
    expect(clamp01(-2)).toBe(0);
    expect(clamp01(2)).toBe(1);
    expect(clamp01(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clamp01(0.3)).toBe(0.3);
  });
});

describe("orb params", () => {
  it.each([
    ["IDLE", "none"],
    ["LISTENING", "mic"],
    ["THINKING", "none"],
    ["SPEAKING", "agent"],
    ["ENDED", "none"],
  ] as const)("state %s uses level source %s", (state, source) => {
    expect(levelSourceForState(state)).toBe(source);
  });

  it("IDLE and ENDED are slower and quieter than a live call and ignore the level", () => {
    const listening = orbParamsForState("LISTENING", 0);
    const speaking = orbParamsForState("SPEAKING", 0);
    for (const state of ["IDLE", "ENDED"] as const) {
      const quiet = orbParamsForState(state, 0);
      const loud = orbParamsForState(state, 1);
      expect(loud).toEqual(quiet);
      expect(quiet.speed).toBeLessThan(listening.speed);
      expect(quiet.speed).toBeLessThan(speaking.speed);
      expect(quiet.displacement).toBeLessThan(listening.displacement);
      expect(quiet.glow).toBeLessThan(listening.glow);
      // A slow breathing pulse keeps the idle orb alive, weaker than THINKING.
      expect(quiet.pulse).toBeGreaterThan(0);
      expect(quiet.pulse).toBeLessThan(orbParamsForState("THINKING", 0).pulse);
    }
  });

  it("LISTENING and SPEAKING react to the level", () => {
    for (const state of ["LISTENING", "SPEAKING"] as const) {
      const quiet = orbParamsForState(state, 0);
      const loud = orbParamsForState(state, 1);
      expect(loud.displacement).toBeGreaterThan(quiet.displacement);
      expect(loud.glow).toBeGreaterThan(quiet.glow);
      expect(loud.scale).toBeGreaterThan(quiet.scale);
    }
  });

  it("THINKING has no audio reaction and uses rotation and pulse", () => {
    const quiet = orbParamsForState("THINKING", 0);
    expect(orbParamsForState("THINKING", 1)).toEqual(quiet);
    expect(quiet.spin).toBeGreaterThan(orbParamsForState("IDLE", 0).spin);
    expect(quiet.pulse).toBe(1);
  });

  it("clamps the level to [0, 1]", () => {
    expect(orbParamsForState("SPEAKING", 7)).toEqual(orbParamsForState("SPEAKING", 1));
    expect(orbParamsForState("LISTENING", -3)).toEqual(orbParamsForState("LISTENING", 0));
  });

  it("reduced motion caps movement in every state", () => {
    for (const state of ["IDLE", "LISTENING", "THINKING", "SPEAKING", "ENDED"] as const) {
      const p = orbParamsForState(state, 1, true);
      expect(p.displacement).toBeLessThanOrEqual(REDUCED_MOTION_LIMITS.displacement);
      expect(p.speed).toBeLessThanOrEqual(REDUCED_MOTION_LIMITS.speed);
      expect(p.spin).toBeLessThanOrEqual(REDUCED_MOTION_LIMITS.spin);
      expect(p.scale).toBeLessThanOrEqual(1 + REDUCED_MOTION_LIMITS.scaleDelta);
      expect(p.pulse).toBe(0);
      expect(p.bounce).toBe(0);
    }
  });

  it("the mouth follows the agent voice only in SPEAKING", () => {
    expect(orbParamsForState("SPEAKING", 0.7).mouth).toBeCloseTo(0.7, 6);
    expect(orbParamsForState("SPEAKING", 0).mouth).toBe(0);
    for (const state of ["IDLE", "LISTENING", "THINKING", "ENDED"] as const) {
      expect(orbParamsForState(state, 1).mouth).toBe(0);
    }
    // Reduced motion keeps the mouth: it shows who talks.
    expect(orbParamsForState("SPEAKING", 0.5, true).mouth).toBeCloseTo(0.5, 6);
  });

  it("only THINKING looks up, and idle bounces the most", () => {
    expect(orbParamsForState("THINKING", 0).gaze).toBe(1);
    for (const state of ["IDLE", "LISTENING", "SPEAKING", "ENDED"] as const) {
      expect(orbParamsForState(state, 1).gaze).toBe(0);
      expect(orbParamsForState(state, 1).bounce).toBeLessThanOrEqual(orbParamsForState("IDLE", 0).bounce);
    }
  });

  it("approaches the target over time", () => {
    const from = orbParamsForState("IDLE", 0);
    const to = orbParamsForState("SPEAKING", 1);
    expect(approachParams(from, to, 0)).toEqual(from);
    const mid = approachParams(from, to, 350, 350);
    expect(mid.glow).toBeCloseTo(from.glow + (to.glow - from.glow) * (1 - Math.exp(-1)), 6);
    const end = approachParams(from, to, 1e6, 350);
    expect(end.displacement).toBeCloseTo(to.displacement, 6);
  });

  it("glow breathes with the pulse, stays in [0, 1] and is constant with no pulse", () => {
    expect(pulseGlow(0.4, 0, 2.1)).toBe(0.4);
    for (let t = 0; t < 10; t += 0.37) {
      const g = pulseGlow(0.42, 0.6, t);
      expect(Math.abs(g - 0.42)).toBeLessThanOrEqual(0.42 * 0.18 * 0.6 + 1e-9);
      expect(pulseGlow(0.95, 1, t)).toBeLessThanOrEqual(1);
    }
  });

  it("pulse is 1 with no pulse and stays within 3.5 %", () => {
    expect(pulseScale(0, 1.234)).toBe(1);
    for (let t = 0; t < 10; t += 0.37) {
      const s = pulseScale(1, t);
      expect(Math.abs(s - 1)).toBeLessThanOrEqual(0.035 + 1e-9);
    }
  });
});
