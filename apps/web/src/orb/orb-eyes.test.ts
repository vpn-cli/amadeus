// @vitest-environment node
import { describe, expect, it } from "vitest";
import { eyeLids, MAX_EYE_SIZE } from "./orb-eyes.js";

const open = { eyeOpen: 1, blink: 1, squint: 0, lidL: 0, lidR: 0 };

describe("eyeLids", () => {
  it("open eyes have both lids open at the normal size", () => {
    expect(eyeLids(open)).toEqual({ upperL: 1, upperR: 1, lowerL: 1, lowerR: 1, squint: 0, size: 1 });
  });

  it("a blink closes both lids of both eyes", () => {
    const l = eyeLids({ ...open, blink: 0 });
    expect([l.upperL, l.upperR, l.lowerL, l.lowerR]).toEqual([0, 0, 0, 0]);
  });

  it("a full smile closes the eyes into arcs", () => {
    const l = eyeLids({ ...open, squint: 1 });
    expect([l.upperL, l.upperR, l.lowerL, l.lowerR]).toEqual([0, 0, 0, 0]);
    expect(l.squint).toBe(1);
  });

  it("an extra lid lowers one eye only, as in THINKING", () => {
    const l = eyeLids({ eyeOpen: 0.92, blink: 1, squint: 0, lidL: 0.18, lidR: 0.06 });
    expect(l.upperL).toBeCloseTo(0.92 * 0.82, 9);
    expect(l.upperR).toBeCloseTo(0.92 * 0.94, 9);
    expect(l.upperL).toBeLessThan(l.upperR);
    // The lower lids stay open while the upper lids are well open.
    expect(l.lowerL).toBe(1);
    expect(l.lowerR).toBe(1);
  });

  it("the lower lid rises only when the upper lid is nearly down", () => {
    expect(eyeLids({ ...open, eyeOpen: 0.45 }).lowerL).toBe(1);
    expect(eyeLids({ ...open, eyeOpen: 0.2 }).lowerL).toBeLessThan(0.75);
    expect(eyeLids({ ...open, eyeOpen: 0.2 }).lowerL).toBeGreaterThan(0);
  });

  it("wide eyes grow, up to a limit", () => {
    expect(eyeLids({ ...open, eyeOpen: 1.3 }).size).toBeCloseTo(1.075, 9);
    expect(eyeLids({ ...open, eyeOpen: 1.6 }).size).toBeCloseTo(MAX_EYE_SIZE, 9);
    expect(eyeLids({ ...open, eyeOpen: 3 }).size).toBeCloseTo(MAX_EYE_SIZE, 9);
    expect(eyeLids({ ...open, eyeOpen: 0.5 }).size).toBe(1);
  });

  it("a value that is not finite gives closed lids, not NaN", () => {
    const l = eyeLids({ eyeOpen: Number.NaN, blink: 1, squint: Number.NaN, lidL: 0, lidR: 0 });
    for (const value of Object.values(l)) {
      expect(Number.isFinite(value)).toBe(true);
    }
    expect(l.upperL).toBe(0);
  });
});
