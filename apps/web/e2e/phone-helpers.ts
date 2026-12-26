/**
 * Pure helpers of the phone check (e2e/phone.e2e.ts): the viewports, the pass rule, the verdict and
 * the 2 result lines. No Playwright, no file system and no browser API, so that Vitest can test them.
 */

export const PHONE_VIEWPORT = { width: 390, height: 844 } as const;
export const WIDE_VIEWPORT = { width: 1440, height: 900 } as const;

/** The pass rule. The phone check prints it before the first result line. */
export const PASS_RULE_LINE =
  "Pass rule: overflow = 0 px in each of the 4 overflow cases, and absent = 0 in each of the 2 reveal cases.";

export type PhoneView = "landing" | "call";
export type OrbKind = "webgl" | "css";

/** One overflow case: scrollWidth - clientWidth of the root element, in px. */
export interface OverflowCase {
  view: PhoneView;
  orb: OrbKind;
  renderer: string;
  scrollY: number;
  scrollWidth: number;
  clientWidth: number;
  overflowPx: number;
  offenders: string[];
}

/** One reveal case: the [data-reveal] blocks that are absent from the accessibility tree before a scroll. */
export interface RevealCase {
  reducedMotion: "off" | "on";
  scrollY: number;
  total: number;
  absent: number;
  absentIndexes: number[];
}

export interface PhoneVerdict {
  pass: boolean;
  failures: string[];
}

const VIEWS: readonly PhoneView[] = ["landing", "call"];
const ORBS: readonly OrbKind[] = ["webgl", "css"];
const MOTIONS: readonly RevealCase["reducedMotion"][] = ["off", "on"];

/** The horizontal overflow of the page, in px. */
export function overflowPx(scrollWidth: number, clientWidth: number): number {
  return scrollWidth - clientWidth;
}

/**
 * Applies the pass rule. The result is a pass only if there are exactly 4 overflow cases (one for each
 * pair of view and orb), each with 0 px, and exactly 2 reveal cases ("off" and "on"), each with 0 absent.
 * The failures list has one text item for each failed item.
 */
export function judgePhone(
  overflow: readonly OverflowCase[],
  reveal: readonly RevealCase[],
): PhoneVerdict {
  const failures: string[] = [];

  if (overflow.length !== VIEWS.length * ORBS.length) {
    failures.push(`${overflow.length} overflow cases (must be ${VIEWS.length * ORBS.length})`);
  }
  for (const view of VIEWS) {
    for (const orb of ORBS) {
      const count = overflow.filter((c) => c.view === view && c.orb === orb).length;
      if (count !== 1) {
        failures.push(`${count} overflow cases for ${view} ${orb} (must be 1)`);
      }
    }
  }
  for (const c of overflow) {
    if (c.overflowPx !== 0) {
      failures.push(`${c.view} ${c.orb}: an overflow of ${c.overflowPx} px (rule: 0 px)`);
    }
  }

  if (reveal.length !== MOTIONS.length) {
    failures.push(`${reveal.length} reveal cases (must be ${MOTIONS.length})`);
  }
  for (const motion of MOTIONS) {
    const count = reveal.filter((c) => c.reducedMotion === motion).length;
    if (count !== 1) {
      failures.push(`${count} reveal cases with reduced motion ${motion} (must be 1)`);
    }
  }
  for (const c of reveal) {
    if (c.absent !== 0) {
      failures.push(
        `reduced motion ${c.reducedMotion}: ${c.absent} of ${c.total} reveal blocks absent (rule: 0)`,
      );
    }
  }

  return { pass: failures.length === 0, failures };
}

/** "Result 1 (overflow): max <max> px; <view> <orb> <n> px, ..." in the given sequence of the cases. */
export function overflowResultLine(overflow: readonly OverflowCase[]): string {
  if (overflow.length === 0) {
    throw new Error("overflowResultLine: no overflow case");
  }
  const max = Math.max(...overflow.map((c) => c.overflowPx));
  const cases = overflow.map((c) => `${c.view} ${c.orb} ${c.overflowPx} px`).join(", ");
  return `Result 1 (overflow): max ${max} px; ${cases}`;
}

/** "Result 2 (reveal): <a> of <t> blocks absent with reduced motion off; <a> of <t> ... on". */
export function revealResultLine(reveal: readonly RevealCase[]): string {
  const off = reveal.find((c) => c.reducedMotion === "off");
  const on = reveal.find((c) => c.reducedMotion === "on");
  if (!off || !on) {
    throw new Error(`revealResultLine: the ${off ? "on" : "off"} case is missing`);
  }
  return (
    `Result 2 (reveal): ${off.absent} of ${off.total} blocks absent with reduced motion off; ` +
    `${on.absent} of ${on.total} blocks absent with reduced motion on`
  );
}
