import type { EvalLlmProvider } from "../llm-provider.js";

/** The verdict of the faithfulness judge for one turn. */
export type JudgeVerdict = "faithful" | "not_faithful";

/**
 * Where a turn goes. "judge": the turn goes to the judge. Each other value names the deterministic
 * rule that decides the turn, so the turn does not go to the judge (see `routeTurn`).
 */
export type JudgeRoute = "judge" | "scenario_not_run" | "no_tool_result" | "no_reply" | "failed_check";

/** Why a turn that went to the judge has no verdict. Such a turn is never a pass. */
export type NotJudgedCause = "no_recording" | "bad_recording" | "stale_recording" | "bad_output";

/**
 * The faithfulness result of one turn. `turnIndex` starts at 0. A turn with the route "judge" has a
 * verdict or a `notJudged` cause, not the two. A turn with a different route has `verdict` null and
 * `notJudged` null.
 */
export interface TurnFaithfulness {
  readonly scenarioId: string;
  readonly turnIndex: number;
  readonly route: JudgeRoute;
  readonly verdict: JudgeVerdict | null;
  readonly notJudged: NotJudgedCause | null;
  /** One sentence: the reason of the judge, the problem of the recording or the rule that decides. */
  readonly detail: string;
}

/** The faithfulness results of one suite run. */
export interface FaithfulnessSummary {
  /** The judge model. */
  readonly model: string;
  /** The judge provider of the run. No key means groq. */
  readonly provider?: EvalLlmProvider;
  /** The version of the judge prompt (`JUDGE_PROMPT_VERSION`). */
  readonly promptVersion: string;
  /** `false` if the run did not use the judge, for example with no judge recording. */
  readonly judgeRan: boolean;
  readonly turns: readonly TurnFaithfulness[];
}

/**
 * The counts of a faithfulness summary. `sent` = turns with the route "judge". `judged` = turns with
 * a verdict. `notJudged` = `sent` - `judged`. `faithful` + `notFaithful` = `judged`.
 */
export interface FaithfulnessCounts {
  readonly turns: number;
  readonly sent: number;
  readonly judged: number;
  readonly faithful: number;
  readonly notFaithful: number;
  readonly notJudged: number;
  readonly notSent: Readonly<Record<Exclude<JudgeRoute, "judge">, number>>;
  readonly notJudgedByCause: Readonly<Record<NotJudgedCause, number>>;
}

/** Counts the turns of a summary by route, verdict and cause. */
export function countFaithfulness(summary: FaithfulnessSummary): FaithfulnessCounts {
  const notSent: Record<Exclude<JudgeRoute, "judge">, number> = {
    scenario_not_run: 0,
    no_tool_result: 0,
    no_reply: 0,
    failed_check: 0,
  };
  const notJudgedByCause: Record<NotJudgedCause, number> = {
    no_recording: 0,
    bad_recording: 0,
    stale_recording: 0,
    bad_output: 0,
  };
  let sent = 0;
  let faithful = 0;
  let notFaithful = 0;
  for (const turn of summary.turns) {
    if (turn.route !== "judge") {
      notSent[turn.route] += 1;
      continue;
    }
    sent += 1;
    if (turn.verdict === "faithful") {
      faithful += 1;
    } else if (turn.verdict === "not_faithful") {
      notFaithful += 1;
    } else if (turn.notJudged !== null) {
      notJudgedByCause[turn.notJudged] += 1;
    }
  }
  const judged = faithful + notFaithful;
  return {
    turns: summary.turns.length,
    sent,
    judged,
    faithful,
    notFaithful,
    notJudged: sent - judged,
    notSent,
    notJudgedByCause,
  };
}

/** Gives the result of one turn, or `undefined` if the summary has no such turn. */
export function findTurnFaithfulness(
  summary: FaithfulnessSummary,
  scenarioId: string,
  turnIndex: number,
): TurnFaithfulness | undefined {
  return summary.turns.find((turn) => turn.scenarioId === scenarioId && turn.turnIndex === turnIndex);
}

const NOT_JUDGED_TEXT: Readonly<Record<NotJudgedCause, string>> = {
  no_recording: "no judge recording",
  bad_recording: "judge recording not valid",
  stale_recording: "judge recording out of date",
  bad_output: "judge output not parsed",
};

const NOT_SENT_TEXT: Readonly<Record<Exclude<JudgeRoute, "judge">, string>> = {
  scenario_not_run: "scenario did not run to its end",
  no_tool_result: "no tool result",
  no_reply: "no reply",
  failed_check: "a check fails",
};

/** The text of a cause for the report. */
export function notJudgedCauseText(cause: NotJudgedCause): string {
  return NOT_JUDGED_TEXT[cause];
}

/** The text of a rule that keeps a turn from the judge, for the report. */
export function notSentText(route: Exclude<JudgeRoute, "judge">): string {
  return NOT_SENT_TEXT[route];
}
