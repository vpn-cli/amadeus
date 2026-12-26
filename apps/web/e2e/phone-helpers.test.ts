// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  PASS_RULE_LINE,
  PHONE_VIEWPORT,
  WIDE_VIEWPORT,
  judgePhone,
  overflowPx,
  overflowResultLine,
  revealResultLine,
  type OrbKind,
  type OverflowCase,
  type PhoneView,
  type RevealCase,
} from "./phone-helpers.js";

function overflowCase(view: PhoneView, orb: OrbKind, px: number): OverflowCase {
  return {
    view,
    orb,
    renderer: orb,
    scrollY: 0,
    scrollWidth: 390 + px,
    clientWidth: 390,
    overflowPx: px,
    offenders: px > 0 ? [`canvas class="orb-canvas" right ${390 + px} px`] : [],
  };
}

function revealCase(reducedMotion: "off" | "on", absent: number, total = 11): RevealCase {
  return {
    reducedMotion,
    scrollY: 0,
    total,
    absent,
    absentIndexes: Array.from({ length: absent }, (_, i) => i),
  };
}

function allOverflow(values: readonly [number, number, number, number]): OverflowCase[] {
  return [
    overflowCase("landing", "webgl", values[0]),
    overflowCase("landing", "css", values[1]),
    overflowCase("call", "webgl", values[2]),
    overflowCase("call", "css", values[3]),
  ];
}

describe("phone-helpers", () => {
  it("passes when each overflow is 0 px and no block is absent", () => {
    expect(PASS_RULE_LINE).toBe(
      "Pass rule: overflow = 0 px in each of the 4 overflow cases, and absent = 0 in each of the 2 reveal cases.",
    );
    expect(PHONE_VIEWPORT).toEqual({ width: 390, height: 844 });
    expect(WIDE_VIEWPORT).toEqual({ width: 1440, height: 900 });

    const verdict = judgePhone(allOverflow([0, 0, 0, 0]), [revealCase("off", 0), revealCase("on", 0)]);
    expect(verdict.pass).toBe(true);
    expect(verdict.failures).toEqual([]);
  });

  it("fails when one overflow case is 1 px", () => {
    expect(overflowPx(390, 390)).toBe(0);
    expect(overflowPx(391, 390)).toBe(1);
    expect(overflowPx(451, 390)).toBe(61);

    const verdict = judgePhone(allOverflow([0, 0, 0, 1]), [revealCase("off", 0), revealCase("on", 0)]);
    expect(verdict.pass).toBe(false);
    expect(verdict.failures).toHaveLength(1);
    expect(typeof verdict.failures[0]).toBe("string");
  });

  it("fails when one reveal block is absent with reduced motion off", () => {
    const verdict = judgePhone(allOverflow([0, 0, 0, 0]), [revealCase("off", 1), revealCase("on", 0)]);
    expect(verdict.pass).toBe(false);
    expect(verdict.failures).toHaveLength(1);
    expect(typeof verdict.failures[0]).toBe("string");
  });

  it("fails when a case is missing", () => {
    const reveal = [revealCase("off", 0), revealCase("on", 0)];

    const threeCases = allOverflow([0, 0, 0, 0]).slice(0, 3);
    const missingCallCss = judgePhone(threeCases, reveal);
    expect(missingCallCss.pass).toBe(false);
    expect(missingCallCss.failures.length).toBeGreaterThan(0);

    const duplicate = [
      overflowCase("landing", "webgl", 0),
      overflowCase("landing", "webgl", 0),
      overflowCase("call", "webgl", 0),
      overflowCase("call", "css", 0),
    ];
    const duplicatePair = judgePhone(duplicate, reveal);
    expect(duplicatePair.pass).toBe(false);
    expect(duplicatePair.failures.length).toBeGreaterThan(0);

    const fiveCases = [...allOverflow([0, 0, 0, 0]), overflowCase("call", "css", 0)];
    expect(judgePhone(fiveCases, reveal).pass).toBe(false);

    const missingOn = judgePhone(allOverflow([0, 0, 0, 0]), [revealCase("off", 0)]);
    expect(missingOn.pass).toBe(false);
    expect(missingOn.failures.length).toBeGreaterThan(0);

    const twoOff = judgePhone(allOverflow([0, 0, 0, 0]), [revealCase("off", 0), revealCase("off", 0)]);
    expect(twoOff.pass).toBe(false);

    const noCases = judgePhone([], []);
    expect(noCases.pass).toBe(false);
    expect(noCases.failures.length).toBeGreaterThan(0);
  });

  it("formats the 2 result lines with units", () => {
    expect(overflowResultLine(allOverflow([0, 3, 61, 2]))).toBe(
      "Result 1 (overflow): max 61 px; landing webgl 0 px, landing css 3 px, call webgl 61 px, call css 2 px",
    );
    expect(overflowResultLine(allOverflow([0, 0, 0, 0]))).toBe(
      "Result 1 (overflow): max 0 px; landing webgl 0 px, landing css 0 px, call webgl 0 px, call css 0 px",
    );
    expect(() => overflowResultLine([])).toThrow(Error);

    expect(revealResultLine([revealCase("off", 11), revealCase("on", 0)])).toBe(
      "Result 2 (reveal): 11 of 11 blocks absent with reduced motion off; 0 of 11 blocks absent with reduced motion on",
    );
    expect(revealResultLine([revealCase("on", 0), revealCase("off", 11)])).toBe(
      "Result 2 (reveal): 11 of 11 blocks absent with reduced motion off; 0 of 11 blocks absent with reduced motion on",
    );
    expect(() => revealResultLine([revealCase("off", 0)])).toThrow(Error);
    expect(() => revealResultLine([revealCase("on", 0)])).toThrow(Error);
  });
});
