// Locked verifier test of run 20261227-0447-resumeweb, subtask S2.
// Table tests of the pure two-stage barge-in decision (decideBargeIn) and of the URL option (resolveBargeInConfig).
// Do not change this file.
import { describe, expect, it } from "vitest";
import {
  BARGE_IN_COMMIT_MS_MAX,
  BARGE_IN_COMMIT_MS_MIN,
  BARGE_IN_COMMIT_QUERY_PARAM,
  BARGE_IN_QUERY_PARAM,
  BARGE_IN_TWO_STAGE_VALUE,
  INITIAL_BARGE_IN_STATE,
  decideBargeIn,
  resolveBargeInConfig,
  type BargeInAction,
  type BargeInConfig,
  type BargeInEvent,
  type BargeInState,
} from "./barge-in.js";

type Kind = BargeInEvent["kind"];

interface Step {
  readonly kind: Kind;
  /** Time of the event in ms after the first onset, as a function of the commit limit. */
  readonly at: (limitMs: number) => number;
}

interface Row {
  readonly name: string;
  readonly steps: readonly Step[];
  readonly actions: readonly BargeInAction[];
  /** Final state; onsetAtMs is relative to the first onset (t0). */
  readonly final: { readonly phase: "playing" } | { readonly phase: "paused"; readonly onsetAfterT0: number };
}

const onset = (at: (l: number) => number): Step => ({ kind: "onset", at });
const speechEnd = (at: (l: number) => number): Step => ({ kind: "speech_end", at });
const time = (at: (l: number) => number): Step => ({ kind: "time", at });

const ROWS: readonly Row[] = [
  {
    name: "onset gives pause",
    steps: [onset(() => 0)],
    actions: ["pause"],
    final: { phase: "paused", onsetAfterT0: 0 },
  },
  {
    name: "onset then speech_end at onset + limit - 1 gives continue",
    steps: [onset(() => 0), speechEnd((l) => l - 1)],
    actions: ["pause", "continue"],
    final: { phase: "playing" },
  },
  {
    name: "onset then speech_end at onset + limit gives commit",
    steps: [onset(() => 0), speechEnd((l) => l)],
    actions: ["pause", "commit"],
    final: { phase: "playing" },
  },
  {
    name: "onset then speech_end after the limit gives commit",
    steps: [onset(() => 0), speechEnd((l) => l + 250)],
    actions: ["pause", "commit"],
    final: { phase: "playing" },
  },
  {
    name: "onset then time at onset + limit - 1 gives none and stays paused",
    steps: [onset(() => 0), time((l) => l - 1)],
    actions: ["pause", "none"],
    final: { phase: "paused", onsetAfterT0: 0 },
  },
  {
    name: "onset then time at onset + limit gives commit",
    steps: [onset(() => 0), time((l) => l)],
    actions: ["pause", "commit"],
    final: { phase: "playing" },
  },
  {
    name: "onset, time below the limit, then time at the limit gives none, then commit",
    steps: [onset(() => 0), time((l) => Math.floor(l / 2)), time((l) => l)],
    actions: ["pause", "none", "commit"],
    final: { phase: "playing" },
  },
  {
    name: "a second onset in the pause gives none, and the commit time stays at the first onset + limit",
    steps: [onset(() => 0), onset((l) => Math.floor(l / 2)), time((l) => l - 1), time((l) => l)],
    actions: ["pause", "none", "none", "commit"],
    final: { phase: "playing" },
  },
  {
    name: "a second onset in the pause keeps onsetAtMs of the first onset",
    steps: [onset(() => 0), onset((l) => Math.floor(l / 2))],
    actions: ["pause", "none"],
    final: { phase: "paused", onsetAfterT0: 0 },
  },
  {
    name: "onset, second onset, then speech_end before the limit gives continue",
    steps: [onset(() => 0), onset((l) => Math.floor(l / 3)), speechEnd((l) => l - 1)],
    actions: ["pause", "none", "continue"],
    final: { phase: "playing" },
  },
  {
    name: "onset, speech_end (continue), then a new onset gives pause again with the new onset time",
    steps: [onset(() => 0), speechEnd((l) => l - 1), onset((l) => l + 100)],
    actions: ["pause", "continue", "pause"],
    final: { phase: "paused", onsetAfterT0: -1 },
  },
  {
    name: "speech_end in playing gives none",
    steps: [speechEnd(() => 0)],
    actions: ["none"],
    final: { phase: "playing" },
  },
  {
    name: "time in playing gives none",
    steps: [time((l) => l * 3)],
    actions: ["none"],
    final: { phase: "playing" },
  },
  {
    name: "after continue, a speech_end and a time give none (state playing)",
    steps: [onset(() => 0), speechEnd((l) => l - 1), speechEnd((l) => l), time((l) => l * 2)],
    actions: ["pause", "continue", "none", "none"],
    final: { phase: "playing" },
  },
  {
    name: "after commit, a speech_end and a time give none (state playing)",
    steps: [onset(() => 0), time((l) => l), speechEnd((l) => l + 10), time((l) => l * 2)],
    actions: ["pause", "commit", "none", "none"],
    final: { phase: "playing" },
  },
];

const LIMITS_MS = [300, 800] as const;
const T0_MS = [0, 12_345.5] as const;

const CASES = LIMITS_MS.flatMap((limitMs) =>
  T0_MS.flatMap((t0) => ROWS.map((row) => ({ limitMs, t0, row, label: `${row.name} [limit ${limitMs} ms, t0 ${t0} ms]` }))),
);

describe("decideBargeIn (table, time as a parameter)", () => {
  it.each(CASES)("$label", ({ limitMs, t0, row }) => {
    let state: BargeInState = INITIAL_BARGE_IN_STATE;
    const actions: BargeInAction[] = [];
    const states: BargeInState[] = [];
    for (const step of row.steps) {
      const event = { kind: step.kind, atMs: t0 + step.at(limitMs) } as BargeInEvent;
      const decision = decideBargeIn(state, event, limitMs);
      actions.push(decision.action);
      state = decision.state;
      states.push(state);
    }
    expect(actions).toEqual(row.actions);

    // The phase after each step: "pause" and "none" in a pause keep "paused"; continue and commit give "playing".
    row.actions.forEach((action, i) => {
      if (action === "pause") {
        expect(states[i]).toEqual({ phase: "paused", onsetAtMs: t0 + row.steps[i]!.at(limitMs) });
      }
      if (action === "continue" || action === "commit") {
        expect(states[i]).toEqual({ phase: "playing" });
      }
    });

    if (row.final.phase === "playing") {
      expect(state).toEqual({ phase: "playing" });
    } else if (row.final.onsetAfterT0 >= 0) {
      expect(state).toEqual({ phase: "paused", onsetAtMs: t0 + row.final.onsetAfterT0 });
    } else {
      // The last onset of the row starts the new pause.
      const last = row.steps[row.steps.length - 1]!;
      expect(state).toEqual({ phase: "paused", onsetAtMs: t0 + last.at(limitMs) });
    }
  });

  it("starts in the playing state", () => {
    expect(INITIAL_BARGE_IN_STATE).toEqual({ phase: "playing" });
  });

  it.each([
    { name: "a paused state and a time event", state: { phase: "paused", onsetAtMs: 100 } as BargeInState, event: { kind: "time", atMs: 900 } as BargeInEvent },
    { name: "a paused state and a speech_end event", state: { phase: "paused", onsetAtMs: 100 } as BargeInState, event: { kind: "speech_end", atMs: 300 } as BargeInEvent },
    { name: "a paused state and an onset event", state: { phase: "paused", onsetAtMs: 100 } as BargeInState, event: { kind: "onset", atMs: 200 } as BargeInEvent },
    { name: "a playing state and an onset event", state: { phase: "playing" } as BargeInState, event: { kind: "onset", atMs: 200 } as BargeInEvent },
  ])("does not change a frozen input state: $name", ({ state, event }) => {
    const frozenState = Object.freeze({ ...state });
    const frozenEvent = Object.freeze({ ...event });
    const copyState = JSON.parse(JSON.stringify(frozenState)) as unknown;
    const copyEvent = JSON.parse(JSON.stringify(frozenEvent)) as unknown;
    expect(() => decideBargeIn(frozenState, frozenEvent, 800)).not.toThrow();
    expect(frozenState).toEqual(copyState);
    expect(frozenEvent).toEqual(copyEvent);
  });

  it("gives the same result for the same input (no clock and no hidden state)", () => {
    const state: BargeInState = { phase: "paused", onsetAtMs: 1000 };
    const a = decideBargeIn(state, { kind: "time", atMs: 1799 }, 800);
    const b = decideBargeIn(state, { kind: "time", atMs: 1799 }, 800);
    expect(a).toEqual(b);
    expect(a).toEqual({ state: { phase: "paused", onsetAtMs: 1000 }, action: "none" });
    expect(decideBargeIn(state, { kind: "time", atMs: 1800 }, 800)).toEqual({
      state: { phase: "playing" },
      action: "commit",
    });
  });
});

describe("resolveBargeInConfig (URL option)", () => {
  it("exports the names and the limits of the URL option", () => {
    expect(BARGE_IN_QUERY_PARAM).toBe("bargein");
    expect(BARGE_IN_TWO_STAGE_VALUE).toBe("two-stage");
    expect(BARGE_IN_COMMIT_QUERY_PARAM).toBe("bargein_commit_ms");
    expect(BARGE_IN_COMMIT_MS_MIN).toBe(1);
    expect(BARGE_IN_COMMIT_MS_MAX).toBe(5000);
  });

  const ONE_STAGE: BargeInConfig = { mode: "one-stage" };

  it.each<{ search: string; expected: BargeInConfig }>([
    { search: "", expected: ONE_STAGE },
    { search: "?bargein=two-stage&bargein_commit_ms=800", expected: { mode: "two-stage", commitLimitMs: 800 } },
    { search: "?bargein=two-stage", expected: ONE_STAGE },
    { search: "?bargein_commit_ms=800", expected: ONE_STAGE },
    { search: "?bargein=two-stage&bargein_commit_ms=0", expected: ONE_STAGE },
    { search: "?bargein=two-stage&bargein_commit_ms=1", expected: { mode: "two-stage", commitLimitMs: 1 } },
    { search: "?bargein=two-stage&bargein_commit_ms=5000", expected: { mode: "two-stage", commitLimitMs: 5000 } },
    { search: "?bargein=two-stage&bargein_commit_ms=5001", expected: ONE_STAGE },
    { search: "?bargein=two-stage&bargein_commit_ms=abc", expected: ONE_STAGE },
    { search: "?bargein=two-stage&bargein_commit_ms=12.5", expected: ONE_STAGE },
    { search: "?bargein=two-stage&bargein_commit_ms=-5", expected: ONE_STAGE },
    { search: "?bargein=two-stage&bargein_commit_ms=", expected: ONE_STAGE },
    { search: "?bargein=other&bargein_commit_ms=800", expected: ONE_STAGE },
    { search: "?mode=echo&bargein=two-stage&bargein_commit_ms=600", expected: { mode: "two-stage", commitLimitMs: 600 } },
  ])("search '$search' gives $expected.mode", ({ search, expected }) => {
    expect(resolveBargeInConfig(search)).toEqual(expected);
  });
});
