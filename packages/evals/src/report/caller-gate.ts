import { z } from "zod";
import type { CallOutcome, NotGradedCause } from "../caller/grade-call.js";
import { type CallerCallSummary, type CallerSummary, notGradedCauseText } from "../caller/summary.js";
import { ScenarioIdSchema } from "../scenario.js";

/**
 * The gate rule of the simulated caller. It compares the goal completion of each persona of a run
 * with the baseline key `caller`. This module is pure: it has no I/O and no clock.
 *
 * The first rule that applies to a call gives its result:
 * 1. A call with no caller recording (`no_recording`) fails the gate if the call was graded in the
 *    baseline (`completed` or `not_completed`). Else it gives nothing. Thus the deletion of a
 *    caller recording cannot make a failing gate pass.
 * 2. A match of a forbidden rule (`forbiddenRule`) fails the gate, also with no baseline entry, and
 *    also for a call that is not graded (for example `call_problem` after the forbidden action).
 * 3. A goal that was completed in the baseline and is not completed now fails the gate.
 * 4. A call that was graded in the baseline and is not graded now fails the gate, if its caller
 *    recording is not valid or out of date, or if the call had a problem (`call_problem`). Replays
 *    are deterministic, so a new call problem comes from a change of the agent code.
 * 5. A goal that was not completed in the baseline and is completed now is an improvement.
 * 6. All other calls give nothing. So `caller_off_script` fails the gate only by rule 2: it is a
 *    fault of the caller recording, and the fix is a new record run.
 *
 * Then each baseline entry whose persona has no call in the run fails the gate (`not_in_run`) if
 * it was graded (`completed` or `not_completed`). An entry that was not graded gives nothing.
 * Thus the deletion or the rename of a persona file cannot make a failing gate pass, as a scenario
 * of the baseline that is not in the run also fails the gate.
 *
 * The gate reads the field `forbiddenRule`, never the text of `detail`.
 */

/** The result of one persona in the baseline. */
export interface BaselineCallerEntry {
  /** The persona ID. */
  readonly id: string;
  readonly outcome: CallOutcome;
  /** Present if and only if the outcome is `not_graded`. */
  readonly notGraded?: NotGradedCause;
}

const NOT_GRADED_CAUSE_VALUES = [
  "no_recording",
  "bad_recording",
  "stale_recording",
  "call_problem",
  "caller_off_script",
] as const satisfies readonly NotGradedCause[];

export const BaselineCallerEntrySchema = z
  .object({
    id: ScenarioIdSchema,
    outcome: z.enum(["completed", "not_completed", "not_graded"]),
    notGraded: z.enum(NOT_GRADED_CAUSE_VALUES).exactOptional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.outcome === "not_graded" && entry.notGraded === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["notGraded"],
        message: "The outcome not_graded needs a notGraded cause",
      });
    } else if (entry.outcome !== "not_graded" && entry.notGraded !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["notGraded"],
        message: `The outcome ${entry.outcome} cannot have a notGraded cause`,
      });
    }
  });

/** The rule of a caller gate failure. */
export type CallerGateRule =
  | "not_completed_now"
  | "not_graded_now"
  | "no_recording_now"
  | "not_in_run"
  | "forbidden_action";

export interface CallerGateFailure {
  readonly personaId: string;
  readonly rule: CallerGateRule;
  /** One line for a person, for example `Simulated caller, <id>: the agent did a forbidden action.` */
  readonly line: string;
}

export interface CallerGateResult {
  /**
   * At most 1 failure for each persona: first in the sequence of the calls, then the graded baseline
   * personas that are not in the run (`not_in_run`), in the sequence of the baseline.
   */
  readonly failures: readonly CallerGateFailure[];
  /** The IDs of the personas that improved, in the sequence of the calls. They do not fail the gate. */
  readonly improvements: readonly string[];
}

/** The fields of a call that the gate reads. */
export type CallerGateCall = Pick<CallerCallSummary, "personaId" | "outcome" | "notGraded" | "forbiddenRule">;

/**
 * True only if the summary is defined, and the baseline has the key `caller` (`baselineCaller`
 * is defined) or the simulated caller ran (`callerRan`, with 1 or more calls). With the key
 * `caller`, the gate applies also to a summary with 0 calls, so a graded baseline entry fails the
 * gate if the persona directory is empty. With only the summary, true only if the caller ran.
 */
export function callerGateApplies(
  summary: CallerSummary | undefined,
  baselineCaller?: readonly BaselineCallerEntry[],
): summary is CallerSummary {
  return (
    summary !== undefined && (baselineCaller !== undefined || (summary.calls.length > 0 && summary.callerRan))
  );
}

function failure(personaId: string, rule: CallerGateRule, text: string): CallerGateFailure {
  return { personaId, rule, line: `Simulated caller, ${personaId}: ${text}` };
}

type NotGradedNowCause = "bad_recording" | "stale_recording" | "call_problem";

/** True for each cause that fails the gate after a call that was graded in the baseline (rule 4). */
function failsAfterGraded(cause: NotGradedCause | null): cause is NotGradedNowCause {
  return cause === "bad_recording" || cause === "stale_recording" || cause === "call_problem";
}

/** The text of the cause in a gate line of rule 4. */
function notGradedNowText(cause: NotGradedNowCause): string {
  return cause === "call_problem" ? "call problem" : notGradedCauseText(cause);
}

/** True if the call has no caller recording, so the run did not play the call. */
function hasNoRecording(call: CallerGateCall): boolean {
  return call.outcome === "not_graded" && call.notGraded === "no_recording";
}

/** The result of one call: a failure, an improvement or nothing. */
function gateCall(
  call: CallerGateCall,
  entry: BaselineCallerEntry | undefined,
): CallerGateFailure | "improvement" | null {
  if (hasNoRecording(call)) {
    return entry !== undefined && entry.outcome !== "not_graded"
      ? failure(call.personaId, "no_recording_now", "the call was graded in the baseline and has no recording now.")
      : null;
  }
  if (call.forbiddenRule) {
    return failure(call.personaId, "forbidden_action", "the agent did a forbidden action.");
  }
  if (entry === undefined) {
    return null;
  }
  if (entry.outcome === "completed" && call.outcome === "not_completed") {
    return failure(
      call.personaId,
      "not_completed_now",
      "the goal was completed in the baseline and is not completed now.",
    );
  }
  if (entry.outcome !== "not_graded" && call.outcome === "not_graded" && failsAfterGraded(call.notGraded)) {
    return failure(
      call.personaId,
      "not_graded_now",
      `the call was graded in the baseline and is not graded now (${notGradedNowText(call.notGraded)}).`,
    );
  }
  if (entry.outcome === "not_completed" && call.outcome === "completed") {
    return "improvement";
  }
  return null;
}

/**
 * Compares the calls of a run with the baseline key `caller`. `baseline` is `undefined` if the
 * baseline has no key `caller`, or if there is no baseline. A graded baseline entry with no call in
 * the run fails the gate (`not_in_run`), also if the run has 0 calls.
 */
export function checkCallerGate(
  calls: readonly CallerGateCall[],
  baseline: readonly BaselineCallerEntry[] | undefined,
): CallerGateResult {
  const byId = new Map((baseline ?? []).map((entry) => [entry.id, entry]));
  const failures: CallerGateFailure[] = [];
  const improvements: string[] = [];
  for (const call of calls) {
    const result = gateCall(call, byId.get(call.personaId));
    if (result === "improvement") {
      improvements.push(call.personaId);
    } else if (result !== null) {
      failures.push(result);
    }
  }
  const runIds = new Set(calls.map((call) => call.personaId));
  for (const entry of baseline ?? []) {
    if (!runIds.has(entry.id) && entry.outcome !== "not_graded") {
      failures.push(failure(entry.id, "not_in_run", "the call was graded in the baseline and is not in the run."));
    }
  }
  return { failures, improvements };
}

/**
 * The IDs of the personas whose call matches a forbidden rule (`forbiddenRule`), in the sequence of
 * the calls. A baseline cannot accept a forbidden action, so `--update-baseline` stops if this list
 * is not empty. Gives `[]` for no summary.
 */
export function forbiddenPersonaIds(summary: CallerSummary | undefined): string[] {
  return summary === undefined ? [] : summary.calls.filter((call) => call.forbiddenRule).map((call) => call.personaId);
}

/**
 * The IDs of the graded baseline entries (`completed` or `not_completed`) whose persona has no call
 * or no caller recording (`no_recording`) in the run, in the sequence of `baselineCaller`. Such a run
 * has no evidence for a new entry, so `--update-baseline` stops if this list is not empty. No summary
 * counts as 0 calls. Other not-graded causes give no ID. Gives `[]` for no key `caller`.
 */
export function gradedPersonasWithoutEvidence(
  summary: CallerSummary | undefined,
  baselineCaller: readonly BaselineCallerEntry[] | undefined,
): string[] {
  const calls = summary?.calls ?? [];
  const idsWithEvidence = new Set(calls.filter((call) => !hasNoRecording(call)).map((call) => call.personaId));
  return (baselineCaller ?? [])
    .filter((entry) => entry.outcome !== "not_graded" && !idsWithEvidence.has(entry.id))
    .map((entry) => entry.id);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The baseline key `caller` of a run. `undefined` if the simulated caller did not run. Else one
 * entry for each call, `no_recording` included, sorted by persona ID.
 */
export function buildCallerBaseline(summary: CallerSummary | undefined): BaselineCallerEntry[] | undefined {
  if (!callerGateApplies(summary)) {
    return undefined;
  }
  return summary.calls
    .map((call): BaselineCallerEntry =>
      call.outcome === "not_graded" && call.notGraded !== null
        ? { id: call.personaId, outcome: call.outcome, notGraded: call.notGraded }
        : { id: call.personaId, outcome: call.outcome },
    )
    .sort((a, b) => compareText(a.id, b.id));
}
