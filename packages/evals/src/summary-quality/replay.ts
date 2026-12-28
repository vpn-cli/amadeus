import type { EvalLlmProvider } from "../llm-provider.js";
import { checkSummaryReply, type SummaryCheckResult, type SummaryRule } from "./checks.js";
import type { LoadedSummaryFixture } from "./fixture.js";
import { readSummaryRecording, summaryRecordingFile } from "./recording.js";

/**
 * The replay step of the summary quality eval. It reads the recorded summary replies, grades each
 * one with rules A to E, and gives one line for each fixture and the RESULT line. It grades only the
 * recordings of the selected provider and model, so one result never mixes 2 runs. It sends no request.
 */

/** The last line of a replay with no graded fixture. */
export const SUMMARY_NOT_RUN_LINE = "Summary quality: not run. No fixture has a recorded reply.";

export type SummaryOutcomeStatus = "graded" | "not_recorded" | "bad_recording" | "out_of_date" | "other_run";

/** The provider and the model of the selected run. */
export interface SummaryRunSource {
  readonly provider: EvalLlmProvider;
  readonly model: string;
}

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
  readonly source: SummaryRunSource;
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

/** The problem text of a recording of another provider or model, or null if it agrees with `source`. */
function otherRunProblem(file: string, recording: SummaryRunSource, source: SummaryRunSource): string | null {
  if (recording.provider === source.provider && recording.model === source.model) return null;
  return (
    `${file} has the provider ${recording.provider} and the model ${recording.model},` +
    ` not ${source.provider} and ${source.model}`
  );
}

/**
 * Grades the recording of each fixture, in fixture sequence. A fixture with no recording gives
 * not_recorded. A recording of another provider or model gives other_run, and it is not graded. A
 * recording file with no fixture is ignored.
 */
export async function runSummaryQuality(options: {
  readonly fixtures: readonly LoadedSummaryFixture[];
  readonly recordingsDir: string;
  readonly provider: EvalLlmProvider;
  readonly model: string;
}): Promise<SummaryQualityRun> {
  const source: SummaryRunSource = { provider: options.provider, model: options.model };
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
      case "ok": {
        const problem = otherRunProblem(summaryRecordingFile(options.recordingsDir, fixture.id), read.recording, source);
        outcomes.push(
          problem === null
            ? {
                fixtureId: fixture.id,
                status: "graded",
                check: checkSummaryReply(fixture.transcript, read.recording.reply),
                problem: null,
              }
            : { fixtureId: fixture.id, status: "other_run", check: null, problem },
        );
        break;
      }
    }
  }
  return { source, outcomes, totals: totalsOf(outcomes) };
}

/** True if 1 or more recordings are bad, out of date or of another run. */
export function hasSummaryRecordingProblem(run: SummaryQualityRun): boolean {
  return run.outcomes.some(
    (outcome) =>
      outcome.status === "bad_recording" || outcome.status === "out_of_date" || outcome.status === "other_run",
  );
}

/** The RESULT line of a replay, with the keys in a fixed sequence. */
export function formatSummaryResultLine(totals: SummaryQualityTotals, source: SummaryRunSource): string {
  return (
    `RESULT summary-quality n=${totals.n} valid=${totals.valid} passed=${totals.passed} missed=${totals.missed}` +
    ` invented=${totals.invented} status_wrong=${totals.statusWrong} not_found_wrong=${totals.notFoundWrong}` +
    ` invalid=${totals.invalid} not_found_omitted=${totals.notFoundOmitted}` +
    ` provider=${source.provider} model=${source.model}`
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
    case "other_run":
      return `fixture ${outcome.fixtureId}: recording of another run: ${outcome.problem ?? ""}`;
  }
}

/**
 * The text of a replay: one line for each fixture, in sequence, then the RESULT line if 1 or more
 * fixtures were graded, else SUMMARY_NOT_RUN_LINE.
 */
export function formatSummaryRunText(run: SummaryQualityRun): string {
  const lines = run.outcomes.map(outcomeLine);
  lines.push(run.totals.n > 0 ? formatSummaryResultLine(run.totals, run.source) : SUMMARY_NOT_RUN_LINE);
  return lines.join("\n");
}
