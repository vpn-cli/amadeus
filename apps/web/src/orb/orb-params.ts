import type { SessionState } from "@amadeus/protocol";
import { clamp01 } from "./levels.js";

/**
 * Pure mapping from the server state and an audio level to orb parameters.
 * The renderers (WebGL and CSS) read these values only.
 */

export type LevelSource = "mic" | "agent" | "none";

export interface OrbParams {
  /** Vertex displacement amplitude, in sphere radii. */
  readonly displacement: number;
  /** Speed of the noise field (1 = base speed). */
  readonly speed: number;
  /** Fresnel glow intensity in [0, 1]. */
  readonly glow: number;
  /** Uniform scale of the orb. */
  readonly scale: number;
  /** Rotation speed in radians per second. */
  readonly spin: number;
  /** Strength of the slow breathing pulse in [0, 1]. */
  readonly pulse: number;
  /** How far the mouth opens, in [0, 1]. It follows the agent voice in SPEAKING. */
  readonly mouth: number;
  /** Eyes look up and the head tilts (THINKING), in [0, 1]. */
  readonly gaze: number;
  /** Strength of the idle hop and sway, in [0, 1]. 0 for reduced motion. */
  readonly bounce: number;
}

/** Upper limits when prefers-reduced-motion is set. */
export const REDUCED_MOTION_LIMITS = {
  displacement: 0.06,
  speed: 0.15,
  spin: 0.03,
  scaleDelta: 0.02,
} as const;

/** Which level drives the orb in each state. THINKING, IDLE and ENDED use no level. */
export function levelSourceForState(state: SessionState): LevelSource {
  switch (state) {
    case "LISTENING":
      return "mic";
    case "SPEAKING":
      return "agent";
    default:
      return "none";
  }
}

/** Target parameters for a state. level is in [0, 1] and is ignored if the state has no level source. */
export function orbParamsForState(
  state: SessionState,
  level: number,
  reducedMotion = false,
): OrbParams {
  const l = levelSourceForState(state) === "none" ? 0 : clamp01(level);
  let params: OrbParams;
  switch (state) {
    case "LISTENING":
      params = {
        displacement: 0.1 + 0.14 * l,
        speed: 0.5 + 0.6 * l,
        glow: 0.5 + 0.4 * l,
        scale: 1 + 0.16 * l,
        spin: 0.05,
        pulse: 0,
        mouth: 0,
        gaze: 0,
        bounce: 0.5,
      };
      break;
    case "THINKING":
      params = {
        displacement: 0.05,
        speed: 0.25,
        glow: 0.55,
        scale: 1,
        spin: 0.35,
        pulse: 1,
        mouth: 0,
        gaze: 1,
        bounce: 0.3,
      };
      break;
    case "SPEAKING":
      params = {
        displacement: 0.1 + 0.18 * l,
        speed: 0.55 + 0.8 * l,
        glow: 0.6 + 0.4 * l,
        scale: 1 + 0.2 * l,
        spin: 0.06,
        pulse: 0,
        mouth: l,
        gaze: 0,
        bounce: 0.7,
      };
      break;
    case "IDLE":
    case "ENDED":
    default:
      // Idle: calm but alive. A slow flow, a slow drift and a breathing pulse.
      params = {
        displacement: 0.085,
        speed: 0.3,
        glow: 0.42,
        scale: 1,
        spin: 0.08,
        pulse: 0.6,
        mouth: 0,
        gaze: 0,
        bounce: 1,
      };
      break;
  }
  return reducedMotion ? limitForReducedMotion(params) : params;
}

/** Caps movement for prefers-reduced-motion. The glow (brightness) can still change. */
export function limitForReducedMotion(params: OrbParams): OrbParams {
  return {
    displacement: Math.min(params.displacement, REDUCED_MOTION_LIMITS.displacement),
    speed: Math.min(params.speed, REDUCED_MOTION_LIMITS.speed),
    glow: params.glow,
    scale: Math.min(params.scale, 1 + REDUCED_MOTION_LIMITS.scaleDelta),
    spin: Math.min(params.spin, REDUCED_MOTION_LIMITS.spin),
    pulse: 0,
    mouth: params.mouth,
    gaze: params.gaze,
    bounce: 0,
  };
}

/** Moves each parameter toward its target with a time constant tauMs. */
export function approachParams(
  current: OrbParams,
  target: OrbParams,
  dtMs: number,
  tauMs = 350,
): OrbParams {
  if (!(dtMs > 0)) {
    return current;
  }
  const a = tauMs > 0 ? 1 - Math.exp(-dtMs / tauMs) : 1;
  const mix = (from: number, to: number): number => from + (to - from) * a;
  return {
    displacement: mix(current.displacement, target.displacement),
    speed: mix(current.speed, target.speed),
    glow: mix(current.glow, target.glow),
    scale: mix(current.scale, target.scale),
    spin: mix(current.spin, target.spin),
    pulse: mix(current.pulse, target.pulse),
    mouth: mix(current.mouth, target.mouth),
    gaze: mix(current.gaze, target.gaze),
    bounce: mix(current.bounce, target.bounce),
  };
}

/** Pulse multiplier for the orb scale at time tSec. Period is about 4 s. */
export function pulseScale(pulse: number, tSec: number): number {
  return 1 + 0.035 * clamp01(pulse) * Math.sin(tSec * 1.6);
}

/** Glow that breathes with the pulse (in phase with pulseScale). Result is in [0, 1]. */
export function pulseGlow(glow: number, pulse: number, tSec: number): number {
  return clamp01(glow * (1 + 0.18 * clamp01(pulse) * Math.sin(tSec * 1.6)));
}
