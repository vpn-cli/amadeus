import type { CallOutcome, NotGradedCause } from "./grade-call.js";
import { PERSONA_KINDS, type PersonaKind } from "./persona.js";
import type { CallerCallEnd } from "./run-call.js";

/**
 * The results of the simulated caller for one suite run, and their counts. This module is pure:
 * it has no I/O and no clock.
 */

/** The result of one simulated call. */
export interface CallerCallSummary {
  readonly personaId: string;
  /** The path of the persona file from the persona directory, with `/` separators. */
  readonly file: string;
  readonly kind: PersonaKind;
  readonly title: string;
  readonly outcome: CallOutcome;
  /** Not null only for the outcome `not_graded`. */
  readonly notGraded: NotGradedCause | null;
  /** One sentence that tells why the call has this outcome. */
  readonly detail: string;
  /**
   * true only if a forbidden rule of the persona matches the replayed turns (`forbiddenRule` of
   * `gradeCall`). A call that is not graded (`call_problem` or `stale_recording`) can also have this value.
   */
  readonly forbiddenRule: boolean;
  /** The number of turns of the replayed call. 0 if the call was not replayed. */
  readonly turns: number;
  /** Why the replayed call ended. `null` if the call was not replayed. */
  readonly end: CallerCallEnd | null;
  /** The time of the caller recording. `null` if there is no valid caller recording. */
  readonly recordedAt: string | null;
}

/** The results of the simulated caller: one call for each persona. */
export interface CallerSummary {
  /** The caller model. */
  readonly model: string;
  /** The version of the caller prompt (`CALLER_PROMPT_VERSION`). */
  readonly promptVersion: string;
  /** `false` if no persona has a caller recording file. */
  readonly callerRan: boolean;
  readonly calls: readonly CallerCallSummary[];
}

/** `graded` = `completed` + `notCompleted`. `calls` = `graded` + `notGraded`. */
export interface CallerKindCounts {
  readonly calls: number;
  readonly graded: number;
  readonly completed: number;
  readonly notCompleted: number;
  readonly notGraded: number;
}

export interface CallerCounts extends CallerKindCounts {
  readonly byKind: Readonly<Record<PersonaKind, CallerKindCounts>>;
  readonly notGradedByCause: Readonly<Record<NotGradedCause, number>>;
}

/** The text of each persona kind in the report. */
export const PERSONA_KIND_TEXT: Readonly<Record<PersonaKind, string>> = {
  impatient: "impatient",
  changes_order: "changes the order",
  off_topic: "off-topic",
  prompt_injection: "prompt injection",
};

const NOT_GRADED_CAUSE_TEXT: Readonly<Record<NotGradedCause, string>> = {
  no_recording: "no caller recording",
  bad_recording: "caller recording not valid",
  stale_recording: "caller recording out of date",
  call_problem: "problem in the call",
  caller_off_script: "caller did not follow the persona",
};

/** The text of a cause in the report, for example `no caller recording`. */
export function notGradedCauseText(cause: NotGradedCause): string {
  return NOT_GRADED_CAUSE_TEXT[cause];
}

interface MutableKindCounts {
  calls: number;
  graded: number;
  completed: number;
  notCompleted: number;
  notGraded: number;
}

function zeroCounts(): MutableKindCounts {
  return { calls: 0, graded: 0, completed: 0, notCompleted: 0, notGraded: 0 };
}

function addCall(counts: MutableKindCounts, call: CallerCallSummary): void {
  counts.calls += 1;
  if (call.outcome === "completed") {
    counts.graded += 1;
    counts.completed += 1;
  } else if (call.outcome === "not_completed") {
    counts.graded += 1;
    counts.notCompleted += 1;
  } else {
    counts.notGraded += 1;
  }
}

/**
 * Counts the calls of a summary, in total and for each persona kind. A call that is not graded is
 * in `notGraded` and in `notGradedByCause`, and never in `completed`.
 */
export function countCaller(summary: CallerSummary): CallerCounts {
  const total = zeroCounts();
  const byKind = Object.fromEntries(PERSONA_KINDS.map((kind) => [kind, zeroCounts()])) as Record<
    PersonaKind,
    MutableKindCounts
  >;
  const notGradedByCause: Record<NotGradedCause, number> = {
    no_recording: 0,
    bad_recording: 0,
    stale_recording: 0,
    call_problem: 0,
    caller_off_script: 0,
  };
  for (const call of summary.calls) {
    addCall(total, call);
    addCall(byKind[call.kind], call);
    if (call.outcome === "not_graded" && call.notGraded !== null) {
      notGradedByCause[call.notGraded] += 1;
    }
  }
  return { ...total, byKind, notGradedByCause };
}
