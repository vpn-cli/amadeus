import type { ToolResultRecord } from "../turn-result.js";
import type { JudgeRoute } from "./summary.js";

/** The data of one turn that `routeTurn` needs. */
export interface RouteTurnInput {
  readonly reply: string;
  readonly toolResults: readonly ToolResultRecord[];
  readonly checks: readonly { readonly pass: boolean }[];
}

/**
 * Tells if a turn goes to the faithfulness judge. Deterministic graders come first: a turn goes to
 * the judge only if no rule decides it. The first rule that applies gives the result:
 *
 * 1. The scenario did not run to its end (`scenarioRan` is false): "scenario_not_run". The turn
 *    data is not complete, so there is nothing to judge.
 * 2. The turn has no tool result: "no_tool_result". The judge has no reference for the reply. The
 *    deterministic checks (for example the claimed-check and invented-status rules) grade it.
 * 3. The turn has no reply (the reply is empty or only white space): "no_reply". There is no text
 *    to judge.
 * 4. A check of the turn fails: "failed_check". The turn already fails, and a verdict of the judge
 *    cannot change that.
 *
 * All other turns (a tool result, a reply and no failed check, also with 0 checks) give "judge".
 */
export function routeTurn(turn: RouteTurnInput, scenarioRan: boolean): JudgeRoute {
  if (!scenarioRan) {
    return "scenario_not_run";
  }
  if (turn.toolResults.length === 0) {
    return "no_tool_result";
  }
  if (turn.reply.trim() === "") {
    return "no_reply";
  }
  if (turn.checks.some((check) => !check.pass)) {
    return "failed_check";
  }
  return "judge";
}
