import { describe, expect, it } from "vitest";
import type { ScenarioCheck } from "../scenario.js";
import { type BaselineTurn, matchTurns } from "./baseline.js";
import type { TurnSummary } from "./run-suite.js";

/**
 * Brute-force checks of the turn match. Each case has two small random lists of turns. The lists
 * come from fixed seeds, so each run of the test uses the same cases.
 */

interface Turn {
  readonly user: string;
  readonly checks: readonly ScenarioCheck[];
}

/** For each baseline turn, the index of its run turn, or `undefined`. */
type Match = readonly (number | undefined)[];

/** Pairs, equal checks and other checks, as the doc comment of `MatchScore` defines them. */
type Score = readonly [pairs: number, equalChecks: number, otherChecks: number];

const CASES = 4000;
const MAX_TURNS = 5;
const MAX_CHECKS = 2;
const USERS: readonly string[] = ["Yes.", "No.", "Hi."];
/** A user text that no random list has. */
const OTHER_USER = "Where is my order?";
const CHECKS: readonly ScenarioCheck[] = [
  { type: "no_markdown" },
  { type: "includes", anyOf: ["tomorrow"] },
  // A second definition of one check type: the match must compare full definitions, not types.
  { type: "includes", anyOf: ["6 PM"] },
  { type: "max_words", value: 40 },
  // Two equal definitions with their keys in a different sequence: the match must compare canonical definitions.
  { type: "tool_call", name: "get_order_status", args: { order_id: "1042", channel: "voice" } },
  { type: "tool_call", name: "get_order_status", args: { channel: "voice", order_id: "1042" } },
];

/**
 * The key of a check definition. This test makes it, and does not use the code under test: JSON
 * with the keys of each object in sorted sequence.
 */
function definitionKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(definitionKey).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${definitionKey(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

type Random = (limit: number) => number;

/** A linear congruential generator. Each call gives an integer from 0 to `limit - 1`. */
function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
}

function itemAt<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`The list has no item ${index}.`);
  }
  return item;
}

function pick<T>(items: readonly T[], random: Random): T {
  return itemAt(items, random(items.length));
}

/** A list of 0 to 5 turns. The user texts repeat often, and a turn can have two equal checks. */
function randomTurns(random: Random): Turn[] {
  return Array.from({ length: random(MAX_TURNS + 1) }, () => ({
    user: pick(USERS, random),
    checks: Array.from({ length: random(MAX_CHECKS + 1) }, () => pick(CHECKS, random)),
  }));
}

function baselineTurns(turns: readonly Turn[]): BaselineTurn[] {
  return turns.map((turn) => ({ user: turn.user, checks: turn.checks.map((check) => ({ check, pass: true })) }));
}

function runTurns(turns: readonly Turn[]): TurnSummary[] {
  return turns.map((turn) => ({
    user: turn.user,
    reply: "",
    toolCalls: [],
    toolResults: [],
    checks: turn.checks.map((check) => ({ check, type: check.type, pass: true, detail: "" })),
  }));
}

/** Each match of two lists: the pairs have equal user texts and keep the sequence of the lists. */
function allMatches(base: readonly Turn[], run: readonly Turn[]): Match[] {
  const matches: Match[] = [];
  const extend = (baseIndex: number, firstRunIndex: number, match: (number | undefined)[]): void => {
    if (baseIndex === base.length) {
      matches.push([...match]);
      return;
    }
    extend(baseIndex + 1, firstRunIndex, [...match, undefined]);
    for (let runIndex = firstRunIndex; runIndex < run.length; runIndex += 1) {
      if (base[baseIndex]?.user === run[runIndex]?.user) {
        extend(baseIndex + 1, runIndex + 1, [...match, runIndex]);
      }
    }
  };
  extend(0, 0, []);
  return matches;
}

/** The number of equal checks of two turns: for each definition, the lower of its two counts. */
function countEqualChecks(a: Turn, b: Turn): number {
  const counts = new Map<string, number>();
  for (const check of a.checks) {
    counts.set(definitionKey(check), (counts.get(definitionKey(check)) ?? 0) + 1);
  }
  let equal = 0;
  for (const check of b.checks) {
    const count = counts.get(definitionKey(check)) ?? 0;
    if (count > 0) {
      equal += 1;
      counts.set(definitionKey(check), count - 1);
    }
  }
  return equal;
}

function scoreOf(base: readonly Turn[], run: readonly Turn[], match: Match): Score {
  let pairs = 0;
  let equalChecks = 0;
  let otherChecks = 0;
  match.forEach((runIndex, baseIndex) => {
    const baseTurn = base[baseIndex];
    const runTurn = runIndex === undefined ? undefined : run[runIndex];
    if (baseTurn !== undefined && runTurn !== undefined) {
      const equal = countEqualChecks(baseTurn, runTurn);
      pairs += 1;
      equalChecks += equal;
      otherChecks += baseTurn.checks.length + runTurn.checks.length - 2 * equal;
    }
  });
  return [pairs, equalChecks, otherChecks];
}

/** True if two turns have an equal user text and equal checks, with each check as often in both. */
function isExactCopy(a: Turn, b: Turn): boolean {
  return a.user === b.user && a.checks.length === b.checks.length && countEqualChecks(a, b) === a.checks.length;
}

/** A positive number if score `a` is better than score `b`, 0 if they are equal. */
function compareScores(a: Score, b: Score): number {
  return a[0] - b[0] || a[1] - b[1] || b[2] - a[2];
}

/** True if each pair has equal user texts, and the run turns of the pairs keep their sequence. */
function isValidMatch(base: readonly Turn[], run: readonly Turn[], match: Match): boolean {
  let lastRunIndex = -1;
  return (
    match.length === base.length &&
    match.every((runIndex, baseIndex) => {
      if (runIndex === undefined) {
        return true;
      }
      const valid = runIndex > lastRunIndex && runIndex < run.length && base[baseIndex]?.user === run[runIndex]?.user;
      lastRunIndex = runIndex;
      return valid;
    })
  );
}

function describeCase(base: readonly Turn[], run: readonly Turn[]): string {
  const turnText = (turn: Turn): string => `${turn.user} [${turn.checks.map((check) => JSON.stringify(check)).join(", ")}]`;
  return `baseline: ${base.map(turnText).join(" | ")}; run: ${run.map(turnText).join(" | ")}`;
}

describe("matchTurns", () => {
  it("gives a valid match with the best score of all matches", () => {
    const random = randomFrom(20261222);
    const problems: string[] = [];
    let casesWithTies = 0;

    for (let index = 0; index < CASES; index += 1) {
      const base = randomTurns(random);
      const run = randomTurns(random);
      const match = matchTurns(baselineTurns(base), runTurns(run));
      const scores = allMatches(base, run).map((candidate) => scoreOf(base, run, candidate));
      const bestScore = scores.reduce((best, score) => (compareScores(score, best) > 0 ? score : best));
      if (scores.filter((score) => compareScores(score, bestScore) === 0).length > 1) {
        casesWithTies += 1;
      }

      if (!isValidMatch(base, run, match)) {
        problems.push(`not a valid match ${JSON.stringify(match)} for ${describeCase(base, run)}`);
      } else if (compareScores(scoreOf(base, run, match), bestScore) !== 0) {
        problems.push(`not a best match ${JSON.stringify(match)} for ${describeCase(base, run)}`);
      }
    }

    expect(problems).toEqual([]);
    // The cases must also reach the tie path of the walk: many cases have two or more best matches.
    expect(casesWithTies).toBeGreaterThan(CASES / 10);
  });

  it("keeps the other pairs if a turn with a user text that the other side does not have is added", () => {
    const random = randomFrom(4242);
    const problems: string[] = [];

    for (let index = 0; index < CASES; index += 1) {
      const base = randomTurns(random);
      const run = randomTurns(random);
      const match = matchTurns(baselineTurns(base), runTurns(run));
      const added: Turn = { user: OTHER_USER, checks: [pick(CHECKS, random)] };

      const baseAt = random(base.length + 1);
      const withBaseTurn = matchTurns(
        baselineTurns([...base.slice(0, baseAt), added, ...base.slice(baseAt)]),
        runTurns(run),
      );
      const expectedWithBaseTurn = [...match.slice(0, baseAt), undefined, ...match.slice(baseAt)];
      if (JSON.stringify(withBaseTurn) !== JSON.stringify(expectedWithBaseTurn)) {
        problems.push(`baseline turn added at ${baseAt}: ${JSON.stringify(withBaseTurn)} for ${describeCase(base, run)}`);
      }

      const runAt = random(run.length + 1);
      const withRunTurn = matchTurns(baselineTurns(base), runTurns([...run.slice(0, runAt), added, ...run.slice(runAt)]));
      const expectedWithRunTurn = match.map((runIndex) =>
        runIndex === undefined || runIndex < runAt ? runIndex : runIndex + 1,
      );
      if (JSON.stringify(withRunTurn) !== JSON.stringify(expectedWithRunTurn)) {
        problems.push(`run turn added at ${runAt}: ${JSON.stringify(withRunTurn)} for ${describeCase(base, run)}`);
      }
    }

    expect(problems).toEqual([]);
  });

  it("matches each baseline turn with itself if the run only adds turns that are not exact copies of a baseline turn", () => {
    const random = randomFrom(777);
    const problems: string[] = [];
    let addedTurns = 0;

    for (let index = 0; index < CASES; index += 1) {
      const base = randomTurns(random);
      const added = randomTurns(random).filter((turn) => !base.some((baseTurn) => isExactCopy(baseTurn, turn)));
      addedTurns += added.length;
      // Put the added turns at random places between the baseline turns.
      const run: Turn[] = [];
      const expected: number[] = [];
      let nextBase = 0;
      let nextAdded = 0;
      while (nextBase < base.length || nextAdded < added.length) {
        if (nextAdded === added.length || (nextBase < base.length && random(2) === 0)) {
          expected.push(run.length);
          run.push(itemAt(base, nextBase));
          nextBase += 1;
        } else {
          run.push(itemAt(added, nextAdded));
          nextAdded += 1;
        }
      }

      const match = matchTurns(baselineTurns(base), runTurns(run));
      if (JSON.stringify(match) !== JSON.stringify(expected)) {
        problems.push(`${JSON.stringify(match)}, not ${JSON.stringify(expected)}, for ${describeCase(base, run)}`);
      }
    }

    expect(problems).toEqual([]);
    expect(addedTurns).toBeGreaterThan(CASES / 2);
  });

  it("matches each remaining turn with itself if the run only removes turns of a baseline with no exact copies", () => {
    const random = randomFrom(31337);
    const problems: string[] = [];
    let removedTurns = 0;

    for (let index = 0; index < CASES; index += 1) {
      const base: Turn[] = [];
      for (const turn of randomTurns(random)) {
        if (!base.some((other) => isExactCopy(other, turn))) {
          base.push(turn);
        }
      }
      const kept = base.map(() => random(2) === 0);
      const run = base.filter((_, baseIndex) => kept[baseIndex]);
      const expected: (number | undefined)[] = [];
      let nextRun = 0;
      for (const isKept of kept) {
        expected.push(isKept ? nextRun : undefined);
        nextRun += isKept ? 1 : 0;
      }
      removedTurns += base.length - run.length;

      const match = matchTurns(baselineTurns(base), runTurns(run));
      if (JSON.stringify(match) !== JSON.stringify(expected)) {
        problems.push(`${JSON.stringify(match)}, not ${JSON.stringify(expected)}, for ${describeCase(base, run)}`);
      }
    }

    expect(problems).toEqual([]);
    expect(removedTurns).toBeGreaterThan(CASES / 2);
  });
});
