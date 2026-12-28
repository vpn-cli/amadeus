import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { canonicalJson } from "../canonical-json.js";
import { DEFAULT_JUDGE_MODEL } from "../judge/config.js";
import {
  type FaithfulnessSummary,
  findTurnFaithfulness,
  type JudgeVerdict,
  notJudgedCauseText,
  type TurnFaithfulness,
} from "../judge/summary.js";
import type { CallerSummary } from "../caller/summary.js";
import { EVAL_LLM_PROVIDERS, type EvalLlmProvider } from "../llm-provider.js";
import { formatIssuePath, type ScenarioCheck, ScenarioCheckSchema, ScenarioIdSchema } from "../scenario.js";
import {
  type BaselineCallerEntry,
  BaselineCallerEntrySchema,
  buildCallerBaseline,
  type CallerGateResult,
  callerGateApplies,
  checkCallerGate,
} from "./caller-gate.js";
import {
  type CheckCounts,
  countSuiteChecks,
  scenarioRan,
  type ScenarioStatus,
  type ScenarioSummary,
  type SuiteSummary,
  type TurnSummary,
} from "./run-suite.js";

/**
 * The baseline: the result of each check of each scenario, and the verdict of the faithfulness
 * judge for each turn that the judge judged, from a run that a person accepted.
 * The gate compares each subsequent run with it. Only an explicit update writes a new baseline.
 *
 * The gate matches the turns of a run with the turns of the baseline by their user texts, in the
 * sequence of the scenario. It matches a check by its full definition. So a check that moves in
 * its turn keeps its result, and a check that changes is a different check.
 *
 * The verdicts of two judges are not comparable. So the baseline also records the provider and the
 * model of its judge, and the gate compares the verdicts only if the judge of the run is that judge.
 */

export const BASELINE_VERSION = 1 as const;

/** The baseline file of this package. It is committed, so CI can read it. */
export const DEFAULT_BASELINE_FILE = fileURLToPath(new URL("../../baseline.json", import.meta.url));

/**
 * The name of the first baseline file: the result of the first record run of the conversation set.
 * The report compares each run with it. The gate does not use it.
 */
export const FIRST_BASELINE_FILE_NAME = "baseline-first.json";

/** The first baseline file: the file `baseline-first.json` in the directory of `baselineFile`. */
export function firstBaselineFileFor(baselineFile: string): string {
  return path.join(path.dirname(baselineFile), FIRST_BASELINE_FILE_NAME);
}

export interface BaselineCheck {
  readonly check: ScenarioCheck;
  readonly pass: boolean;
}

export interface BaselineTurn {
  readonly user: string;
  /**
   * The verdict of the faithfulness judge for the turn. Only a turn that the judge judged has this
   * key. A turn that did not go to the judge, or that was not judged, has no key.
   */
  readonly faithfulness?: JudgeVerdict;
  /** In the sequence of the scenario. */
  readonly checks: readonly BaselineCheck[];
}

export interface BaselineScenario {
  readonly id: string;
  /** In the sequence of the scenario. */
  readonly turns: readonly BaselineTurn[];
}

/** The judge that gave the faithfulness verdicts of a baseline. */
export interface BaselineJudge {
  /** No key means groq. */
  readonly provider?: EvalLlmProvider;
  readonly model: string;
}

export interface Baseline {
  readonly version: typeof BASELINE_VERSION;
  /** The sum of the checks of all scenarios. */
  readonly checks: CheckCounts;
  /**
   * The judge of the faithfulness verdicts. Only a baseline with one or more verdicts has this key.
   * A baseline from before this key can have verdicts and no key (see `baselineJudgeOf`).
   */
  readonly judge?: BaselineJudge;
  /**
   * The goal completion of each persona of the simulated caller, sorted by `id`. Only a baseline
   * from a run with one or more caller recordings has this key.
   */
  readonly caller?: readonly BaselineCallerEntry[];
  /** Sorted by `id`. */
  readonly scenarios: readonly BaselineScenario[];
}

const CountSchema = z.number().int().min(0);

const BaselineCheckSchema = z.object({ check: ScenarioCheckSchema, pass: z.boolean() }).strict();

const JudgeVerdictSchema = z.enum(["faithful", "not_faithful"]);

const BaselineTurnSchema = z
  .object({
    user: z.string().min(1),
    faithfulness: JudgeVerdictSchema.exactOptional(),
    checks: z.array(BaselineCheckSchema),
  })
  .strict();

const BaselineJudgeSchema = z
  .object({ provider: z.enum(EVAL_LLM_PROVIDERS).exactOptional(), model: z.string().min(1) })
  .strict();

const BaselineScenarioSchema = z.object({ id: ScenarioIdSchema, turns: z.array(BaselineTurnSchema).min(1) }).strict();

function countBaselineChecks(scenarios: readonly BaselineScenario[]): CheckCounts {
  const checks = scenarios.flatMap((scenario) => scenario.turns.flatMap((turn) => turn.checks));
  return { total: checks.length, passed: checks.filter((check) => check.pass).length };
}

export const BaselineSchema = z
  .object({
    version: z.literal(BASELINE_VERSION),
    checks: z.object({ total: CountSchema, passed: CountSchema }).strict(),
    judge: BaselineJudgeSchema.exactOptional(),
    caller: z.array(BaselineCallerEntrySchema).exactOptional(),
    scenarios: z.array(BaselineScenarioSchema),
  })
  .strict()
  .superRefine((baseline, ctx) => {
    const seen = new Set<string>();
    baseline.scenarios.forEach((scenario, index) => {
      if (seen.has(scenario.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["scenarios", index, "id"],
          message: `The scenario ID "${scenario.id}" is in the file more than one time`,
        });
      }
      seen.add(scenario.id);
    });
    const seenPersonas = new Set<string>();
    (baseline.caller ?? []).forEach((entry, index) => {
      if (seenPersonas.has(entry.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["caller", index, "id"],
          message: `The persona ID "${entry.id}" is in the key caller more than one time`,
        });
      }
      seenPersonas.add(entry.id);
    });
    const counts = countBaselineChecks(baseline.scenarios);
    if (counts.total !== baseline.checks.total || counts.passed !== baseline.checks.passed) {
      ctx.addIssue({
        code: "custom",
        path: ["checks"],
        message: `The counts do not agree with the scenarios, which have ${counts.passed} passed checks of ${counts.total}`,
      });
    }
  });

export type BaselineParseResult =
  | { readonly ok: true; readonly baseline: Baseline }
  | { readonly ok: false; readonly issues: readonly string[] };

/** Validates baseline data. Each issue is one line: the path of the field, then the reason. */
export function parseBaseline(input: unknown): BaselineParseResult {
  const result = BaselineSchema.safeParse(input);
  if (result.success) {
    return { ok: true, baseline: result.data };
  }
  return {
    ok: false,
    issues: result.error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`),
  };
}

/** Thrown by `buildBaseline` if one or more scenarios did not run to their end. */
export class BaselineBuildError extends Error {
  readonly scenarioIds: readonly string[];

  constructor(scenarioIds: readonly string[]) {
    super(
      `A baseline needs a result for each scenario. These scenarios did not run to their end: ${scenarioIds.join(", ")}.`,
    );
    this.name = "BaselineBuildError";
    this.scenarioIds = scenarioIds;
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The IDs of the scenarios that did not run to their end. */
function scenariosNotRun(suite: SuiteSummary): string[] {
  return suite.scenarios.filter((scenario) => !scenarioRan(scenario.status)).map((scenario) => scenario.id);
}

/**
 * The result of the faithfulness judge for a turn. `undefined` if there is no summary, if the run
 * did not use the judge, or if the summary has no such turn.
 */
function turnFaithfulness(
  faithfulness: FaithfulnessSummary | undefined,
  scenarioId: string,
  turnIndex: number,
): TurnFaithfulness | undefined {
  if (faithfulness === undefined || !faithfulness.judgeRan) {
    return undefined;
  }
  return findTurnFaithfulness(faithfulness, scenarioId, turnIndex);
}

/** The judge of a run. A summary with no provider counts as groq. */
function judgeOf(faithfulness: FaithfulnessSummary): Required<BaselineJudge> {
  return { provider: faithfulness.provider ?? "groq", model: faithfulness.model };
}

/** True if one or more turns of the scenarios have a faithfulness verdict. */
function hasVerdict(scenarios: readonly BaselineScenario[]): boolean {
  return scenarios.some((scenario) => scenario.turns.some((turn) => turn.faithfulness !== undefined));
}

/**
 * The judge of the faithfulness verdicts of a baseline. A baseline with no key `judge` is from
 * before the key existed: its judge counts as groq with the default judge model, because that format
 * recorded no judge. A key with no provider counts as groq.
 */
export function baselineJudgeOf(baseline: Baseline): Required<BaselineJudge> {
  return { provider: baseline.judge?.provider ?? "groq", model: baseline.judge?.model ?? DEFAULT_JUDGE_MODEL };
}

/**
 * The gate line for a run with a judge that is not the judge of the baseline: a different provider
 * or a different model. Gives `null` if the judge is the same, or if there is nothing to compare: the
 * baseline has no verdict, or the run did not use the judge.
 */
export function judgeMismatchLine(baseline: Baseline, faithfulness: FaithfulnessSummary | undefined): string | null {
  if (faithfulness === undefined || !faithfulness.judgeRan || !hasVerdict(baseline.scenarios)) {
    return null;
  }
  const run = judgeOf(faithfulness);
  const base = baselineJudgeOf(baseline);
  if (run.provider === base.provider && run.model === base.model) {
    return null;
  }
  return (
    `The judge of this run is provider ${run.provider}, model ${run.model}, ` +
    `but the judge of the baseline is provider ${base.provider}, model ${base.model}. ` +
    "The gate did not compare the faithfulness verdicts."
  );
}

/**
 * True if the old baseline has one or more faithfulness verdicts and the new baseline has none. An
 * update with such a baseline has no evidence to replace the verdicts, and it stops their comparison.
 */
export function losesAllVerdicts(old: Baseline | null, next: Baseline): boolean {
  return old !== null && hasVerdict(old.scenarios) && !hasVerdict(next.scenarios);
}

/**
 * Makes a baseline from a suite run. A failed check is permitted: the baseline then records that
 * the check fails. Throws `BaselineBuildError` if a scenario did not run to its end.
 *
 * With a faithfulness summary, each turn that has a verdict of the judge keeps that verdict, and the
 * key `judge` records the provider and the model of that judge. A turn with no verdict has no
 * `faithfulness` key, and a baseline with no verdict has no key `judge`. So a run with no verdict
 * gives the same baseline as a call with no summary.
 *
 * With a summary of a simulated caller that ran, the baseline gets the key `caller`: the outcome of
 * each persona. With no summary, or a summary of a caller that did not run, there is no key.
 */
export function buildBaseline(
  suite: SuiteSummary,
  faithfulness?: FaithfulnessSummary,
  caller?: CallerSummary,
): Baseline {
  const notRun = scenariosNotRun(suite);
  if (notRun.length > 0) {
    throw new BaselineBuildError(notRun);
  }
  const scenarios: BaselineScenario[] = suite.scenarios
    .map((scenario) => ({
      id: scenario.id,
      turns: scenario.turns.map((turn, turnIndex): BaselineTurn => {
        const verdict = turnFaithfulness(faithfulness, scenario.id, turnIndex)?.verdict ?? null;
        const checks = turn.checks.map((check) => ({ check: check.check, pass: check.pass }));
        return verdict === null ? { user: turn.user, checks } : { user: turn.user, faithfulness: verdict, checks };
      }),
    }))
    .sort((a, b) => compareText(a.id, b.id));
  const callerEntries = buildCallerBaseline(caller);
  return {
    version: BASELINE_VERSION,
    checks: countBaselineChecks(scenarios),
    ...(faithfulness !== undefined && hasVerdict(scenarios) ? { judge: judgeOf(faithfulness) } : {}),
    ...(callerEntries === undefined ? {} : { caller: callerEntries }),
    scenarios,
  };
}

/** The identity of a check: the canonical JSON of its definition. */
export function checkKey(check: ScenarioCheck): string {
  return canonicalJson(check);
}

/** JSON on one line, with a space after each separator. Object keys are sorted. Undefined values are left out. */
function inlineJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : inlineJson(item))).join(", ")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => compareText(a, b));
    return entries.length === 0
      ? "{}"
      : `{ ${entries.map(([key, item]) => `${JSON.stringify(key)}: ${inlineJson(item)}`).join(", ")} }`;
  }
  return JSON.stringify(value);
}

/** The definition of a check on one line, with `type` first. For example `{ "type": "max_words", "value": 40 }`. */
export function formatCheck(check: ScenarioCheck): string {
  const { type, ...rest } = check;
  const restText = inlineJson(rest);
  return restText === "{}" ? `{ "type": ${JSON.stringify(type)} }` : `{ "type": ${JSON.stringify(type)}, ${restText.slice(2)}`;
}

/**
 * Gives the text of a baseline file. Equal baselines give equal text. Each check is on one line,
 * so a diff shows the check that changed.
 */
export function serializeBaseline(baseline: Baseline): string {
  const scenarios = [...baseline.scenarios].sort((a, b) => compareText(a.id, b.id));
  const lines: string[] = [];
  const last = (index: number, length: number): string => (index === length - 1 ? "" : ",");
  lines.push("{");
  lines.push(`  "version": ${baseline.version},`);
  lines.push(`  "checks": { "total": ${baseline.checks.total}, "passed": ${baseline.checks.passed} },`);
  if (baseline.judge !== undefined) {
    const { provider, model } = baseline.judge;
    const providerText = provider === undefined ? "" : `"provider": ${JSON.stringify(provider)}, `;
    lines.push(`  "judge": { ${providerText}"model": ${JSON.stringify(model)} },`);
  }
  if (baseline.caller !== undefined) {
    const caller = [...baseline.caller].sort((a, b) => compareText(a.id, b.id));
    if (caller.length === 0) {
      lines.push(`  "caller": [],`);
    } else {
      lines.push(`  "caller": [`);
      caller.forEach((entry, entryIndex) => {
        const notGraded = entry.notGraded === undefined ? "" : `, "notGraded": ${JSON.stringify(entry.notGraded)}`;
        lines.push(
          `    { "id": ${JSON.stringify(entry.id)}, "outcome": ${JSON.stringify(entry.outcome)}${notGraded} }${last(entryIndex, caller.length)}`,
        );
      });
      lines.push("  ],");
    }
  }
  if (scenarios.length === 0) {
    lines.push(`  "scenarios": []`);
  } else {
    lines.push(`  "scenarios": [`);
    scenarios.forEach((scenario, scenarioIndex) => {
      lines.push("    {");
      lines.push(`      "id": ${JSON.stringify(scenario.id)},`);
      lines.push(`      "turns": [`);
      scenario.turns.forEach((turn, turnIndex) => {
        lines.push("        {");
        lines.push(`          "user": ${JSON.stringify(turn.user)},`);
        if (turn.faithfulness !== undefined) {
          lines.push(`          "faithfulness": ${JSON.stringify(turn.faithfulness)},`);
        }
        if (turn.checks.length === 0) {
          lines.push(`          "checks": []`);
        } else {
          lines.push(`          "checks": [`);
          turn.checks.forEach((check, checkIndex) => {
            lines.push(
              `            { "pass": ${check.pass}, "check": ${formatCheck(check.check)} }${last(checkIndex, turn.checks.length)}`,
            );
          });
          lines.push("          ]");
        }
        lines.push(`        }${last(turnIndex, scenario.turns.length)}`);
      });
      lines.push("      ]");
      lines.push(`    }${last(scenarioIndex, scenarios.length)}`);
    });
    lines.push("  ]");
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

export class BaselineFileError extends Error {
  readonly file: string;
  readonly problems: readonly string[];

  constructor(file: string, problems: readonly string[]) {
    super(`Baseline problems in ${file} (${problems.length}):\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "BaselineFileError";
    this.file = file;
    this.problems = problems;
  }
}

function isFileNotFound(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

/** Reads a baseline file. Gives `null` if the file does not exist. Throws `BaselineFileError` if it is not valid. */
export async function readBaseline(file: string): Promise<Baseline | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isFileNotFound(err)) {
      return null;
    }
    throw err;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new BaselineFileError(file, [`not valid JSON (${err instanceof Error ? err.message : String(err)})`]);
  }
  const result = parseBaseline(json);
  if (!result.ok) {
    throw new BaselineFileError(file, result.issues);
  }
  return result.baseline;
}

/** Writes a baseline file. Validates the baseline first, so a file on disk is always valid. */
export async function writeBaseline(file: string, baseline: Baseline): Promise<void> {
  const result = parseBaseline(baseline);
  if (!result.ok) {
    throw new BaselineFileError(file, result.issues);
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, serializeBaseline(result.baseline), "utf8");
}

/** The result of the gate for one suite run. */
export interface GateResult {
  /** `true` if there is no recording problem and no failure. */
  readonly pass: boolean;
  /** Scenarios with a recording that is absent, not valid or out of date. One line for each scenario. */
  readonly recordingProblems: readonly string[];
  /** All other reasons why the gate fails. One line for each reason. */
  readonly failures: readonly string[];
  /** Checks that failed in the baseline and pass now. They do not fail the gate. */
  readonly improvements: readonly string[];
  /** The IDs of the scenarios of the run that are not in the baseline. They do not fail the gate. */
  readonly notInBaseline: readonly string[];
  /**
   * The turns and the checks of the run that are not in the baseline, in the scenarios that are in
   * the baseline. One line for each turn or check. They do not fail the gate.
   */
  readonly newTurnsAndChecks: readonly string[];
  readonly runCounts: CheckCounts;
  /** `null` if there is no baseline. */
  readonly baselineCounts: CheckCounts | null;
  /**
   * The result of the gate of the simulated caller. Only a run with one or more caller recordings,
   * or a run against a baseline with the key `caller`, has this key. The line of each caller
   * failure is also at the end of `failures`.
   */
  readonly caller?: CallerGateResult;
}

const STATUS_TEXT: Readonly<Record<ScenarioStatus, string>> = {
  pass: "pass",
  fail: "fail",
  problem: "problem",
  bad_recording: "bad recording",
  not_recorded: "not recorded",
};

/** The status of a scenario as text for a person. */
export function statusText(status: ScenarioStatus): string {
  return STATUS_TEXT[status];
}

/**
 * Gives each item a key that is unique in the list: the key of the item, and its occurrence
 * number among the items with an equal key. So two equal checks in one turn are two items.
 */
function occurrenceKeys<T>(items: readonly T[], keyOf: (item: T) => string): string[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const key = keyOf(item);
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    return `${occurrence}\u0000${key}`;
  });
}

function indexByKey(keys: readonly string[]): Map<string, number> {
  return new Map(keys.map((key, index) => [key, index]));
}

/**
 * The value of a match of turns. For each check definition, the equal checks of a pair are the
 * lower of its two counts in the two turns: two equal checks in one turn are two checks. The other
 * checks of a pair are (the checks of the baseline turn) + (the checks of the run turn) - 2 x (the
 * equal checks). The score adds these numbers for all pairs.
 */
interface MatchScore {
  readonly pairs: number;
  readonly equalChecks: number;
  readonly otherChecks: number;
}

const NO_PAIRS: MatchScore = { pairs: 0, equalChecks: 0, otherChecks: 0 };

/** More pairs is better. Then more equal checks is better. Then fewer other checks is better. */
function isBetter(a: MatchScore, b: MatchScore): boolean {
  if (a.pairs !== b.pairs) {
    return a.pairs > b.pairs;
  }
  if (a.equalChecks !== b.equalChecks) {
    return a.equalChecks > b.equalChecks;
  }
  return a.otherChecks < b.otherChecks;
}

/**
 * Matches the turns of a run with the turns of the baseline. Two matched turns have an equal user
 * text, and the matched pairs keep the sequence of the scenario, as the common lines of a diff do.
 *
 * A best match has the most pairs. Of the matches with the most pairs, a best match has the most
 * equal checks, and then the fewest other checks. The score is a sum for all pairs, so one pair can
 * change the best choice for another pair. An exact copy of a turn has an equal user text and equal
 * checks. If a run keeps each baseline turn and only adds turns that are not exact copies of a
 * baseline turn, each baseline turn matches itself: only that match has a pair for each baseline
 * turn, all checks of the baseline as equal checks, and no other checks.
 *
 * If two matches are still equal, the walk reads the turns from the start, and takes the first rule
 * that applies at each step:
 * 1. If a best match pairs the baseline turn with the run turn, they are a pair.
 * 2. If a best match pairs the baseline turn with a later run turn, the run turn is new.
 * 3. If not, the baseline turn is not in the run.
 * So a turn with a user text that the other side does not have does not change the other pairs.
 *
 * Gives the index of the matched run turn for each baseline turn, or `undefined` if there is none.
 */
export function matchTurns(base: readonly BaselineTurn[], run: readonly TurnSummary[]): (number | undefined)[] {
  const baseCheckKeys = base.map((turn) => occurrenceKeys(turn.checks, (check) => checkKey(check.check)));
  const runCheckKeys = run.map((turn) => new Set(occurrenceKeys(turn.checks, (check) => checkKey(check.check))));
  const width = run.length + 1;
  // The value at i * width + j is the best score for the baseline turns from i and the run turns from j.
  const best = new Array<MatchScore>((base.length + 1) * width).fill(NO_PAIRS);
  const scoreAt = (i: number, j: number): MatchScore => best[i * width + j] ?? NO_PAIRS;
  /** The best score if baseline turn i and run turn j are a pair. `null` if their user texts are not equal. */
  const pairScore = (i: number, j: number): MatchScore | null => {
    const baseTurn = base[i];
    const runTurn = run[j];
    if (baseTurn === undefined || runTurn === undefined || baseTurn.user !== runTurn.user) {
      return null;
    }
    const baseKeys = baseCheckKeys[i] ?? [];
    const runKeys = runCheckKeys[j] ?? new Set<string>();
    const equalChecks = baseKeys.filter((key) => runKeys.has(key)).length;
    const rest = scoreAt(i + 1, j + 1);
    return {
      pairs: rest.pairs + 1,
      equalChecks: rest.equalChecks + equalChecks,
      otherChecks: rest.otherChecks + baseKeys.length + runKeys.size - 2 * equalChecks,
    };
  };

  for (let i = base.length - 1; i >= 0; i -= 1) {
    for (let j = run.length - 1; j >= 0; j -= 1) {
      const skipBase = scoreAt(i + 1, j);
      const skipRun = scoreAt(i, j + 1);
      let score = isBetter(skipBase, skipRun) ? skipBase : skipRun;
      const pair = pairScore(i, j);
      if (pair !== null && !isBetter(score, pair)) {
        score = pair;
      }
      best[i * width + j] = score;
    }
  }

  /** True if a best match of the turns from i and from j pairs baseline turn i with run turn k. */
  const isBestPair = (i: number, j: number, k: number): boolean => {
    const pair = pairScore(i, k);
    return pair !== null && !isBetter(scoreAt(i, j), pair);
  };
  const pairsLater = (i: number, j: number): boolean => {
    for (let k = j + 1; k < run.length; k += 1) {
      if (isBestPair(i, j, k)) {
        return true;
      }
    }
    return false;
  };

  // Follow the best scores from the start with the 3 rules of the doc comment. Each step keeps a best match.
  const matches: (number | undefined)[] = base.map(() => undefined);
  let i = 0;
  let j = 0;
  while (i < base.length && j < run.length) {
    if (isBestPair(i, j, j)) {
      matches[i] = j;
      i += 1;
      j += 1;
    } else if (pairsLater(i, j)) {
      j += 1;
    } else {
      i += 1;
    }
  }
  return matches;
}

interface GateLists {
  readonly failures: string[];
  readonly improvements: string[];
  readonly newTurnsAndChecks: string[];
}

/**
 * Compares the faithfulness verdict of a matched turn with the baseline. `turnName` names the run
 * turn. Only a run turn with the route "judge" gives a line. A turn with no judge recording (the
 * cause `no_recording`) gives no line, so a run with no judge recording does not fail the gate.
 */
function compareFaithfulness(
  baseTurn: BaselineTurn,
  runTurn: TurnFaithfulness | undefined,
  turnName: string,
  lists: GateLists,
): void {
  if (runTurn === undefined || runTurn.route !== "judge") {
    return;
  }
  const before = baseTurn.faithfulness;
  const now = runTurn.verdict;
  if (now === null) {
    if (before !== undefined && runTurn.notJudged !== null && runTurn.notJudged !== "no_recording") {
      lists.failures.push(
        `${turnName}: the turn was judged in the baseline and is not judged now (${notJudgedCauseText(runTurn.notJudged)}).`,
      );
    }
    return;
  }
  if (before === undefined) {
    lists.newTurnsAndChecks.push(`${turnName}: the faithfulness verdict is not in the baseline.`);
  } else if (before === "faithful" && now === "not_faithful") {
    lists.failures.push(`${turnName}: the reply was faithful in the baseline and is not faithful now. ${runTurn.detail}`);
  } else if (before === "not_faithful" && now === "faithful") {
    lists.improvements.push(`${turnName}: the reply was not faithful in the baseline and is faithful now.`);
  }
}

function compareScenario(
  base: BaselineScenario,
  scenario: ScenarioSummary,
  lists: GateLists,
  faithfulness: FaithfulnessSummary | undefined,
): void {
  const runTurnOfBase = matchTurns(base.turns, scenario.turns);
  const matchedRunTurns = new Set<number>();

  base.turns.forEach((baseTurn, baseTurnIndex) => {
    const runTurnIndex = runTurnOfBase[baseTurnIndex];
    const turn = runTurnIndex === undefined ? undefined : scenario.turns[runTurnIndex];
    if (runTurnIndex === undefined || turn === undefined) {
      lists.failures.push(
        `${base.id}, turn ${baseTurnIndex + 1} (${JSON.stringify(baseTurn.user)}): the turn is in the baseline, but not in the run.`,
      );
      return;
    }
    matchedRunTurns.add(runTurnIndex);
    const turnName = `${base.id}, turn ${runTurnIndex + 1}`;
    compareFaithfulness(baseTurn, turnFaithfulness(faithfulness, scenario.id, runTurnIndex), turnName, lists);
    const runCheckByKey = indexByKey(occurrenceKeys(turn.checks, (check) => checkKey(check.check)));
    const baseCheckKeys = occurrenceKeys(baseTurn.checks, (check) => checkKey(check.check));
    const matchedRunChecks = new Set<number>();

    baseTurn.checks.forEach((baseCheck, baseCheckIndex) => {
      const runCheckIndex = runCheckByKey.get(baseCheckKeys[baseCheckIndex] ?? "");
      const check = runCheckIndex === undefined ? undefined : turn.checks[runCheckIndex];
      if (runCheckIndex === undefined || check === undefined) {
        lists.failures.push(
          `${turnName}, check ${formatCheck(baseCheck.check)}: the check is in the baseline, but not in the run.`,
        );
        return;
      }
      matchedRunChecks.add(runCheckIndex);
      const checkName = `${turnName}, check ${runCheckIndex + 1} (${check.type})`;
      if (baseCheck.pass && !check.pass) {
        lists.failures.push(`${checkName}: the check passed in the baseline and fails now. ${check.detail}`);
      } else if (!baseCheck.pass && check.pass) {
        lists.improvements.push(`${checkName}: the check failed in the baseline and passes now.`);
      }
    });

    turn.checks.forEach((check, checkIndex) => {
      if (!matchedRunChecks.has(checkIndex)) {
        lists.newTurnsAndChecks.push(`${turnName}, check ${checkIndex + 1} (${check.type}): the check is not in the baseline.`);
      }
    });
  });

  scenario.turns.forEach((turn, turnIndex) => {
    if (!matchedRunTurns.has(turnIndex)) {
      lists.newTurnsAndChecks.push(
        `${scenario.id}, turn ${turnIndex + 1} (${JSON.stringify(turn.user)}): the turn is not in the baseline.`,
      );
    }
  });
}

/**
 * Compares a suite run with the baseline. The gate is strict and has no tolerance:
 * - a scenario with a recording that is absent, not valid or out of date fails the gate;
 * - a scenario with a session problem fails the gate;
 * - a scenario, a turn or a check that is in the baseline and not in the run fails the gate;
 * - a check that passed in the baseline and fails now fails the gate;
 * - a pass rate lower than that of the baseline fails the gate;
 * - a run with no baseline fails the gate.
 *
 * A turn matches a baseline turn with an equal user text, and the matched turns keep the sequence
 * of the scenario. So if two turns with different user texts change places, the run has a new turn
 * and the baseline has a turn that is not in the run: the conversation in front of a moved turn is
 * different. A check matches a baseline check of the matched turn with an equal definition. A check
 * that changed is not in the baseline, and the check of the baseline with the old definition is not
 * in the run.
 *
 * With a faithfulness summary of a run that used the judge, the gate also compares the verdict of
 * each matched turn of a scenario that ran to its end:
 * - a turn that was faithful in the baseline and is not faithful now fails the gate;
 * - a turn that was judged in the baseline and is not judged now fails the gate, if the judge
 *   recording is not valid or out of date, or if the output of the judge was not parsed;
 * - a turn that was not faithful in the baseline and is faithful now is an improvement;
 * - a verdict that is not in the baseline is a new item, and it does not fail the gate.
 * A turn with no judge recording, and a turn that a deterministic rule decides (so it does not go
 * to the judge), give no line. So with no summary, or with a run that did not use the judge, the
 * result is the same as the result of a call with no summary.
 *
 * If the judge of the run (its provider and its model) is not the judge of the baseline, the gate
 * compares no verdict. It fails with one line that names the two judges (`judgeMismatchLine`).
 *
 * With a summary of a simulated caller that ran, or a baseline with the key `caller`, the gate also
 * applies `checkCallerGate` to each persona (see report/caller-gate.ts). The line of each caller
 * failure goes to the end of `failures`. With no summary, or a summary of a caller that did not run
 * and a baseline with no key `caller`, the result has no key `caller`.
 */
export function checkGate(
  suite: SuiteSummary,
  baseline: Baseline | null,
  faithfulness?: FaithfulnessSummary,
  caller?: CallerSummary,
): GateResult {
  const recordingProblems: string[] = [];
  const lists: GateLists = { failures: [], improvements: [], newTurnsAndChecks: [] };
  const notInBaseline: string[] = [];
  const runCounts = countSuiteChecks(suite);

  for (const scenario of suite.scenarios) {
    if (scenario.status === "bad_recording" || scenario.status === "not_recorded") {
      recordingProblems.push(`${scenario.id}: ${statusText(scenario.status)}. ${scenario.problems.join(" ")}`);
    } else if (scenario.status === "problem") {
      lists.failures.push(`${scenario.id}: the session had a problem. ${scenario.problems.join(" ")}`);
    }
  }

  if (baseline === null) {
    lists.failures.push("There is no baseline. The gate cannot compare the run.");
  } else {
    const judgeMismatch = judgeMismatchLine(baseline, faithfulness);
    if (judgeMismatch !== null) {
      lists.failures.push(judgeMismatch);
    }
    const comparableFaithfulness = judgeMismatch === null ? faithfulness : undefined;
    const byId = new Map(suite.scenarios.map((scenario) => [scenario.id, scenario]));
    const baselineIds = new Set(baseline.scenarios.map((scenario) => scenario.id));
    for (const base of baseline.scenarios) {
      const scenario = byId.get(base.id);
      if (scenario === undefined) {
        lists.failures.push(`${base.id}: the scenario is in the baseline, but not in the run.`);
      } else if (scenarioRan(scenario.status)) {
        compareScenario(base, scenario, lists, comparableFaithfulness);
      }
    }
    for (const scenario of suite.scenarios) {
      if (!baselineIds.has(scenario.id)) {
        notInBaseline.push(scenario.id);
      }
    }
    // Compare the two fractions as integers, so there is no rounding.
    if (runCounts.passed * baseline.checks.total < baseline.checks.passed * runCounts.total) {
      lists.failures.push(
        `The pass rate is lower than the baseline: ${runCounts.passed} of ${runCounts.total} checks pass now, ` +
          `and ${baseline.checks.passed} of ${baseline.checks.total} passed in the baseline.`,
      );
    }
  }

  const baselineCaller = baseline === null ? undefined : baseline.caller;
  const callerGate = callerGateApplies(caller, baselineCaller) ? checkCallerGate(caller.calls, baselineCaller) : undefined;
  if (callerGate !== undefined) {
    lists.failures.push(...callerGate.failures.map((failure) => failure.line));
  }

  return {
    pass: recordingProblems.length === 0 && lists.failures.length === 0,
    recordingProblems,
    failures: lists.failures,
    improvements: lists.improvements,
    notInBaseline,
    newTurnsAndChecks: lists.newTurnsAndChecks,
    runCounts,
    baselineCounts: baseline === null ? null : baseline.checks,
    ...(callerGate === undefined ? {} : { caller: callerGate }),
  };
}

/**
 * The text that tells a person how to add the new scenarios, turns and checks to the baseline. It
 * names no path, so it is correct for each path option of the command.
 */
export const UPDATE_BASELINE_HINT =
  "The baseline does not hold all scenarios, turns and checks of this run. " +
  "If the results are correct, run the same command again with the --update-baseline option. " +
  "That command writes the result of the run as the new baseline.";

/**
 * The hint to update the baseline, or `null`. There is a hint only if the baseline does not hold
 * one or more scenarios, turns or checks of the run, and an update can succeed: an update needs a
 * result for each scenario, so each scenario must run to its end.
 */
export function updateBaselineHint(suite: SuiteSummary, gate: GateResult): string | null {
  const incomplete = gate.notInBaseline.length > 0 || gate.newTurnsAndChecks.length > 0;
  return incomplete && scenariosNotRun(suite).length === 0 ? UPDATE_BASELINE_HINT : null;
}
