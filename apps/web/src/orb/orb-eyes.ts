import type { Pose } from "./orb-character.js";

/**
 * Lid openness of the googly eyes, from the Pose. Pure (no three.js), so tests can
 * check it; the scene sends the result to the shader.
 *
 * The upper lids follow the eye size, the blink and the extra lid of each eye. A
 * happy squint raises the lower lids into a smile, and a full squint closes the
 * eyes into arcs. The lower lid also rises when the upper lid is nearly down (a
 * blink, sleep), so that a closed eye is a line, not a slit at the bottom.
 */
export interface EyeLids {
  /** Upper lid openness of the left and of the right eye: 1 = open, 0 = closed. */
  readonly upperL: number;
  readonly upperR: number;
  /** Lower lid openness of the left and of the right eye: 1 = open, 0 = closed. */
  readonly lowerL: number;
  readonly lowerR: number;
  /** Happy squint, in [0, 1]. It also bends the line where the lids close (a smile arc). */
  readonly squint: number;
  /** Eye size: 1 = normal, up to 1.15 for wide eyes. */
  readonly size: number;
}

/** The largest eye size, for an eyeOpen of 1.6 or more. */
export const MAX_EYE_SIZE = 1.15;

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** Smooth step from 0 to 1 over [0, 1]. */
function smooth01(value: number): number {
  const x = clamp01(value);
  return x * x * (3 - 2 * x);
}

export function eyeLids(
  pose: Pick<Pose, "eyeOpen" | "blink" | "squint" | "lidL" | "lidR">,
): EyeLids {
  const squint = clamp01(pose.squint);
  const base = clamp01(pose.eyeOpen) * clamp01(pose.blink);
  const upperL = base * (1 - clamp01(pose.lidL));
  const upperR = base * (1 - clamp01(pose.lidR));
  const smileClose = 1 - squint * squint * squint;
  const wide = clamp01((pose.eyeOpen - 1) / 0.6);
  return {
    upperL: upperL * smileClose,
    upperR: upperR * smileClose,
    lowerL: (1 - squint) * smooth01(upperL / 0.45),
    lowerR: (1 - squint) * smooth01(upperR / 0.45),
    squint,
    size: 1 + (MAX_EYE_SIZE - 1) * wide,
  };
}
