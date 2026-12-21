import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { formatIssuePath, ScenarioIdSchema, type ScenarioCheckType } from "../scenario.js";
import {
  CHECK_TYPES,
  type CheckCounts,
  countSuiteChecks,
  scenarioRan,
  type ScenarioStatus,
  type ScenarioSummary,
  type SuiteSummary,
} from "./run-suite.js";

/**
 * The baseline: the result of each check of each scenario, from a run that a person accepted.
 * The gate compares each subsequent run with it. Only an explicit update writes a new baseline.
 */

export const BASELINE_VERSION = 1 as const;

/** The baseline file of this package. It is committed, so CI can read it. */
export const DEFAULT_BASELINE_FILE = fileURLToPath(new URL("../../baseline.json", import.meta.url));

export interface BaselineCheck {
  readonly type: ScenarioCheckType;
  readonly pass: boolean;
}

export interface BaselineScenario {
  readonly id: string;
  /** One list for each turn. Each list has one entry for each check of the turn, in the sequence of the scenario. */
  readonly turns: readonly (readonly BaselineCheck[])[];
}

export interface Baseline {
  readonly version: typeof BASELINE_VERSION;
  /** The sum of the checks of all scenarios. */
  readonly checks: CheckCounts;
  /** Sorted by `id`. */
  readonly scenarios: readonly BaselineScenario[];
}

const CountSchema = z.number().int().min(0);

const BaselineCheckSchema = z.object({ type: z.enum(CHECK_TYPES), pass: z.boolean() }).strict();

const BaselineScenarioSchema = z
  .object({ id: ScenarioIdSchema, turns: z.array(z.array(BaselineCheckSchema)).min(1) })
  .strict();

function countBaselineChecks(scenarios: readonly BaselineScenario[]): CheckCounts {
  const checks = scenarios.flatMap((scenario) => scenario.turns.flat());
  return { total: checks.length, passed: checks.filter((check) => check.pass).length };
}

export const BaselineSchema = z
  .object({
    version: z.literal(BASELINE_VERSION),
    checks: z.object({ total: CountSchema, passed: CountSchema }).strict(),
    scenarios: z.array(BaselineScenarioSchema),
  })
  .strict()
  .superRefine((baseline, ctx) => {
    const seen = new Set<string>();
    baseline.scenarios.forEach((scenario, index) => {
      if (seen.has(scenario.id)) {
        ctx.addIssue({ code: "custom", path: ["scenarios", index, "id"], message: `The scenario ID "${scenario.id}" is in the file more than one time` });
      }
      seen.add(scenario.id);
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

/**
 * Makes a baseline from a suite run. A failed check is permitted: the baseline then records that
 * the check fails. Throws `BaselineBuildError` if a scenario did not run to its end.
 */
export function buildBaseline(suite: SuiteSummary): Baseline {
  const notRun = suite.scenarios.filter((scenario) => !scenarioRan(scenario.status)).map((scenario) => scenario.id);
  if (notRun.length > 0) {
    throw new BaselineBuildError(notRun);
  }
  const scenarios: BaselineScenario[] = suite.scenarios
    .map((scenario) => ({
      id: scenario.id,
      turns: scenario.turns.map((turn) => turn.checks.map((check) => ({ type: check.type, pass: check.pass }))),
    }))
    .sort((a, b) => compareText(a.id, b.id));
  return { version: BASELINE_VERSION, checks: countBaselineChecks(scenarios), scenarios };
}

/**
 * Gives the text of a baseline file. Equal baselines give equal text. Each turn is on one line,
 * so a diff shows the turn that changed.
 */
export function serializeBaseline(baseline: Baseline): string {
  const scenarios = [...baseline.scenarios].sort((a, b) => compareText(a.id, b.id));
  const lines: string[] = [];
  lines.push("{");
  lines.push(`  "version": ${baseline.version},`);
  lines.push(`  "checks": { "total": ${baseline.checks.total}, "passed": ${baseline.checks.passed} },`);
  if (scenarios.length === 0) {
    lines.push(`  "scenarios": []`);
  } else {
    lines.push(`  "scenarios": [`);
    scenarios.forEach((scenario, scenarioIndex) => {
      lines.push("    {");
      lines.push(`      "id": ${JSON.stringify(scenario.id)},`);
      lines.push(`      "turns": [`);
      scenario.turns.forEach((turn, turnIndex) => {
        const checks = turn.map((check) => `{ "type": ${JSON.stringify(check.type)}, "pass": ${check.pass} }`);
        lines.push(`        [${checks.join(", ")}]${turnIndex === scenario.turns.length - 1 ? "" : ","}`);
      });
      lines.push("      ]");
      lines.push(`    }${scenarioIndex === scenarios.length - 1 ? "" : ","}`);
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
  readonly runCounts: CheckCounts;
  /** `null` if there is no baseline. */
  readonly baselineCounts: CheckCounts | null;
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

function compareScenario(
  base: BaselineScenario,
  scenario: ScenarioSummary,
  failures: string[],
  improvements: string[],
): void {
  base.turns.forEach((baseTurn, turnIndex) => {
    const turn = scenario.turns[turnIndex];
    const turnName = `${base.id}, turn ${turnIndex + 1}`;
    if (turn === undefined) {
      failures.push(`${turnName}: the turn is in the baseline, but not in the run.`);
      return;
    }
    baseTurn.forEach((baseCheck, checkIndex) => {
      const check = turn.checks[checkIndex];
      const checkName = `${turnName}, check ${checkIndex + 1} (${baseCheck.type})`;
      if (check === undefined || check.type !== baseCheck.type) {
        failures.push(`${checkName}: the check is in the baseline, but not in the run.`);
      } else if (baseCheck.pass && !check.pass) {
        failures.push(`${checkName}: the check passed in the baseline and fails now. ${check.detail}`);
      } else if (!baseCheck.pass && check.pass) {
        improvements.push(`${checkName}: the check failed in the baseline and passes now.`);
      }
    });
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
 */
export function checkGate(suite: SuiteSummary, baseline: Baseline | null): GateResult {
  const recordingProblems: string[] = [];
  const failures: string[] = [];
  const improvements: string[] = [];
  const notInBaseline: string[] = [];
  const runCounts = countSuiteChecks(suite);

  for (const scenario of suite.scenarios) {
    if (scenario.status === "bad_recording" || scenario.status === "not_recorded") {
      recordingProblems.push(`${scenario.id}: ${statusText(scenario.status)}. ${scenario.problems.join(" ")}`);
    } else if (scenario.status === "problem") {
      failures.push(`${scenario.id}: the session had a problem. ${scenario.problems.join(" ")}`);
    }
  }

  if (baseline === null) {
    failures.push("There is no baseline. The gate cannot compare the run.");
  } else {
    const byId = new Map(suite.scenarios.map((scenario) => [scenario.id, scenario]));
    const baselineIds = new Set(baseline.scenarios.map((scenario) => scenario.id));
    for (const base of baseline.scenarios) {
      const scenario = byId.get(base.id);
      if (scenario === undefined) {
        failures.push(`${base.id}: the scenario is in the baseline, but not in the run.`);
      } else if (scenarioRan(scenario.status)) {
        compareScenario(base, scenario, failures, improvements);
      }
    }
    for (const scenario of suite.scenarios) {
      if (!baselineIds.has(scenario.id)) {
        notInBaseline.push(scenario.id);
      }
    }
    // Compare the two fractions as integers, so there is no rounding.
    if (runCounts.passed * baseline.checks.total < baseline.checks.passed * runCounts.total) {
      failures.push(
        `The pass rate is lower than the baseline: ${runCounts.passed} of ${runCounts.total} checks pass now, ` +
          `and ${baseline.checks.passed} of ${baseline.checks.total} passed in the baseline.`,
      );
    }
  }

  return {
    pass: recordingProblems.length === 0 && failures.length === 0,
    recordingProblems,
    failures,
    improvements,
    notInBaseline,
    runCounts,
    baselineCounts: baseline === null ? null : baseline.checks,
  };
}
