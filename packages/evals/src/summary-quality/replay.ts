import { checkSummaryReply, type SummaryCheckResult, type SummaryRule } from "./checks.js";
import type { LoadedSummaryFixture } from "./fixture.js";
import { readSummaryRecording } from "./recording.js";

/**
 * The replay step of the summary quality eval. It reads the recorded summary replies, grades each
 * one with rules A to E, and gives one line for each fixture and the RESULT line. It sends no
 * request.
 */

/** The last line of a replay with no graded fixture. */
export const SUMMARY_NOT_RUN_LINE = "Summary quality: not run. No fixture has a recorded reply.";

export type SummaryOutcomeStatus = "graded" | "not_recorded" | "bad_recording" | "out_of_date";

export interface SummaryFixtureOutcome {
  readonly fixtureId: string;
  readonly status: SummaryOutcomeStatus;
  readonly check: SummaryCheckResult | null;
  readonly problem: string | null;
}

export interface SummaryQualityTotals {
  readonly n: number;
  readonly valid: number;
  readonly passed: number;
  readonly missed: number;
  readonly invented: number;
  readonly statusWrong: number;
  readonly notFoundWrong: number;
  readonly invalid: number;
  readonly notFoundOmitted: number;
}

export interface SummaryQualityRun {
  readonly outcomes: readonly SummaryFixtureOutcome[];
  readonly totals: SummaryQualityTotals;
}

function totalsOf(outcomes: readonly SummaryFixtureOutcome[]): SummaryQualityTotals {
  const checks = outcomes
    .filter((outcome) => outcome.status === "graded")
    .map((outcome) => outcome.check)
    .filter((check): check is SummaryCheckResult => check !== null);
  const sum = (pick: (check: SummaryCheckResult) => readonly string[]): number =>
    checks.reduce((total, check) => total + pick(check).length, 0);
  const n = checks.length;
  const valid = checks.filter((check) => check.valid).length;
  return {
    n,
    valid,
    passed: checks.filter((check) => check.pass).length,
    missed: sum((check) => check.missed),
    invented: sum((check) => check.invented),
    statusWrong: sum((check) => check.statusWrong),
    notFoundWrong: sum((check) => check.notFoundWrong),
    invalid: n - valid,
    notFoundOmitted: sum((check) => check.notFoundOmitted),
  };
}

/**
 * Grades the recording of each fixture, in fixture sequence. A fixture with no recording gives
 * not_recorded. A recording file with no fixture is ignored.
 */
export async function runSummaryQuality(options: {
  readonly fixtures: readonly LoadedSummaryFixture[];
  readonly recordingsDir: string;
}): Promise<SummaryQualityRun> {
  const outcomes: SummaryFixtureOutcome[] = [];
  for (const { fixture } of options.fixtures) {
    const read = await readSummaryRecording(options.recordingsDir, fixture);
    switch (read.status) {
      case "absent":
        outcomes.push({ fixtureId: fixture.id, status: "not_recorded", check: null, problem: null });
        break;
      case "bad":
        outcomes.push({ fixtureId: fixture.id, status: "bad_recording", check: null, problem: read.problem });
        break;
      case "out_of_date":
        outcomes.push({ fixtureId: fixture.id, status: "out_of_date", check: null, problem: read.problem });
        break;
      case "ok":
        outcomes.push({
          fixtureId: fixture.id,
          status: "graded",
          check: checkSummaryReply(fixture.transcript, read.recording.reply),
          problem: null,
        });
        break;
    }
  }
  return { outcomes, totals: totalsOf(outcomes) };
}

/** True if 1 or more recordings are bad or out of date. */
export function hasSummaryRecordingProblem(run: SummaryQualityRun): boolean {
  return run.outcomes.some((outcome) => outcome.status === "bad_recording" || outcome.status === "out_of_date");
}

/** The RESULT line of a replay, with the keys in a fixed sequence. */
export function formatSummaryResultLine(totals: SummaryQualityTotals): string {
  return (
    `RESULT summary-quality n=${totals.n} valid=${totals.valid} passed=${totals.passed} missed=${totals.missed}` +
    ` invented=${totals.invented} status_wrong=${totals.statusWrong} not_found_wrong=${totals.notFoundWrong}` +
    ` invalid=${totals.invalid} not_found_omitted=${totals.notFoundOmitted}`
  );
}

function ruleDetail(rule: SummaryRule, check: SummaryCheckResult): string {
  switch (rule) {
    case "A":
      return `missed=${check.missed.join(",")}`;
    case "B":
      return `invented=${check.invented.join(",")}`;
    case "C":
      return `status_wrong=${check.statusWrong.join(",")}`;
    case "D":
      return `not_found_wrong=${check.notFoundWrong.join(",")}`;
    case "E":
      return `invalid=${check.parseError ?? ""}`;
  }
}

function gradedLine(fixtureId: string, check: SummaryCheckResult): string {
  let line = check.pass
    ? `fixture ${fixtureId}: pass`
    : `fixture ${fixtureId}: fail ${check.failedRules.join(",")}` +
      check.failedRules.map((rule) => ` ${ruleDetail(rule, check)}`).join("");
  if (check.notFoundOmitted.length > 0) {
    line += ` not_found_omitted=${check.notFoundOmitted.join(",")}`;
  }
  return line;
}

function outcomeLine(outcome: SummaryFixtureOutcome): string {
  switch (outcome.status) {
    case "graded":
      return outcome.check === null ? `fixture ${outcome.fixtureId}: not recorded` : gradedLine(outcome.fixtureId, outcome.check);
    case "not_recorded":
      return `fixture ${outcome.fixtureId}: not recorded`;
    case "bad_recording":
      return `fixture ${outcome.fixtureId}: bad recording: ${outcome.problem ?? ""}`;
    case "out_of_date":
      return `fixture ${outcome.fixtureId}: out of date: ${outcome.problem ?? ""}`;
  }
}

/**
 * The text of a replay: one line for each fixture, in sequence, then the RESULT line if 1 or more
 * fixtures were graded, else SUMMARY_NOT_RUN_LINE.
 */
export function formatSummaryRunText(run: SummaryQualityRun): string {
  const lines = run.outcomes.map(outcomeLine);
  lines.push(run.totals.n > 0 ? formatSummaryResultLine(run.totals) : SUMMARY_NOT_RUN_LINE);
  return lines.join("\n");
}
