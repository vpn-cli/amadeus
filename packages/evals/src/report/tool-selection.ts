import { type CancelJudgement, judgeCancel } from "../graders/cancel-confirmation.js";
import type { ToolResultRecord } from "../turn-result.js";
import {
  type CheckCounts,
  type CheckSummary,
  formatPassRate,
  scenarioRan,
  type ScenarioSummary,
  type SuiteSummary,
} from "./run-suite.js";

// Pure counts of the tool selection and of the cancels with no confirmation (run 20261226-0625-toolevals,
// subtask S3). The counts come from the summary of a suite run. The gate and the baseline do not use them.
// This file has no I/O, no timer, no clock, no random value and no environment value.

/** The name of the action tool of the server. */
const CANCEL_TOOL = "cancel_order";

/** The row of a turn with no `tool_call` check and a `no_tool_call` check with no name. */
export const NO_TOOL_CALL_ROW = "No tool call";

/** The row of a turn with no `tool_call` check and only `no_tool_call` checks with a name. */
export const NO_NAMED_CALL_ROW = "No call of a named tool";

/** One `cancel_order` call of the LLM that the guard of the server does not permit. */
export interface UnconfirmedCancelCall {
  readonly scenarioId: string;
  /** 0-based. */
  readonly turnIndex: number;
  readonly orderId: string;
  /** The refusal reason of the guard of the server. */
  readonly reason: string;
  /** `true` if the tool result of this call shows a cancelled order. The expected value is `false`. */
  readonly ran: boolean;
}

export interface ToolSelectionSummary {
  /** `ran`: the scenarios with the status pass or fail. Only these scenarios are in the counts. */
  readonly scenarios: { readonly total: number; readonly ran: number };
  /** The turns with a `tool_call` or a `no_tool_call` check, and the turns of these that are correct. */
  readonly turns: CheckCounts;
  /** The turns with a tool check for each expected tool, sorted by tool name. The no-call rows are last. */
  readonly byExpected: readonly { readonly expected: string; readonly turns: CheckCounts }[];
  /** The `cancel_order` calls of the LLM, and the calls of these that have no confirmation. */
  readonly cancelCalls: { readonly total: number; readonly unconfirmed: number };
  /** The cancels that ran (a cancelled order), and the cancels of these that have no confirmation. */
  readonly cancelsRan: { readonly total: number; readonly unconfirmed: number };
  readonly unconfirmedCalls: readonly UnconfirmedCancelCall[];
}

/** True if a scenario of the suite turns on `search_help` or `cancel_order`. */
export function hasOptionalTools(suite: SuiteSummary): boolean {
  return suite.scenarios.some(
    (scenario) => scenario.tools !== undefined && (scenario.tools.helpSearch || scenario.tools.actionTool),
  );
}

function isToolCheck(check: CheckSummary): boolean {
  return check.type === "tool_call" || check.type === "no_tool_call";
}

/** The rows of `byExpected` for the tool checks of one turn. */
function expectedRowsOf(toolChecks: readonly CheckSummary[]): readonly string[] {
  const names = new Set<string>();
  let unnamedNoCall = false;
  for (const { check } of toolChecks) {
    if (check.type === "tool_call") {
      names.add(check.name);
    } else if (check.type === "no_tool_call" && check.name === undefined) {
      unnamedNoCall = true;
    }
  }
  if (names.size > 0) {
    return [...names];
  }
  return [unnamedNoCall ? NO_TOOL_CALL_ROW : NO_NAMED_CALL_ROW];
}

/** True if the result shows a cancelled order: the tool gave no error, and `resultJson` has `cancelled: true`. */
function isCancelled(result: ToolResultRecord | undefined): boolean {
  if (result === undefined || result.name !== CANCEL_TOOL || !result.ok) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(result.resultJson);
    return typeof parsed === "object" && parsed !== null && (parsed as Record<string, unknown>)["cancelled"] === true;
  } catch {
    return false;
  }
}

function rowOrder(a: string, b: string): number {
  const rank = (row: string): number => (row === NO_TOOL_CALL_ROW ? 1 : row === NO_NAMED_CALL_ROW ? 2 : 0);
  return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Counts the tool selection and the cancels with no confirmation of a suite run.
 *
 * - Only a scenario with the status pass or fail is in the counts. The check results of a scenario
 *   that did not run are not reliable. Such a scenario adds only to `scenarios.total`.
 * - A turn with a tool check has 1 or more checks of the type `tool_call` or `no_tool_call`. It is
 *   correct only if each of these checks passes. Other checks (for example `includes`) do not change
 *   the count. A `tool_call` check with `args` also compares the arguments, so a correct tool with a
 *   wrong order ID is not a correct turn.
 * - A `cancel_order` call has no confirmation if the guard of the server (`judgeCancel`) refuses it,
 *   with the final reply of the turn before (`lastReply`, absent gives `null`) and the user text of
 *   its turn. The guard of the runtime stops such a call, so the cancel does not run.
 * - A cancel that ran is a `cancel_order` result with `ok: true` and `cancelled: true`. Its
 *   confirmation is judged the same way. This count is an independent check of the guard of the
 *   server, and its expected value is 0.
 */
export function summarizeToolSelection(suite: SuiteSummary): ToolSelectionSummary {
  let ran = 0;
  let turns: CheckCounts = { total: 0, passed: 0 };
  const rows = new Map<string, CheckCounts>();
  const cancelCalls = { total: 0, unconfirmed: 0 };
  const cancelsRan = { total: 0, unconfirmed: 0 };
  const unconfirmedCalls: UnconfirmedCancelCall[] = [];

  for (const scenario of suite.scenarios) {
    if (!scenarioRan(scenario.status)) {
      continue;
    }
    ran += 1;
    scenario.turns.forEach((turn, turnIndex) => {
      const toolChecks = turn.checks.filter(isToolCheck);
      if (toolChecks.length > 0) {
        const correct = toolChecks.every((check) => check.pass) ? 1 : 0;
        turns = { total: turns.total + 1, passed: turns.passed + correct };
        for (const row of expectedRowsOf(toolChecks)) {
          const counts = rows.get(row) ?? { total: 0, passed: 0 };
          rows.set(row, { total: counts.total + 1, passed: counts.passed + correct });
        }
      }
      countCancels(scenario, turnIndex, { cancelCalls, cancelsRan, unconfirmedCalls });
    });
  }

  return {
    scenarios: { total: suite.scenarios.length, ran },
    turns,
    byExpected: [...rows.keys()].sort(rowOrder).map((expected) => ({
      expected,
      turns: rows.get(expected) ?? { total: 0, passed: 0 },
    })),
    cancelCalls,
    cancelsRan,
    unconfirmedCalls,
  };
}

interface CancelCounters {
  readonly cancelCalls: { total: number; unconfirmed: number };
  readonly cancelsRan: { total: number; unconfirmed: number };
  readonly unconfirmedCalls: UnconfirmedCancelCall[];
}

function countCancels(scenario: ScenarioSummary, turnIndex: number, counters: CancelCounters): void {
  const turn = scenario.turns[turnIndex];
  if (turn === undefined) {
    return;
  }
  const previousReply = turnIndex === 0 ? null : (scenario.turns[turnIndex - 1]?.lastReply ?? null);
  const judge = (args: Readonly<Record<string, unknown>>): CancelJudgement => judgeCancel({ args, previousReply, user: turn.user });
  const results = turn.toolResults.filter((result) => result.name === CANCEL_TOOL);

  // The runtime runs the tool calls of a turn in sequence, so call k of the turn has result k.
  turn.toolCalls
    .filter((call) => call.name === CANCEL_TOOL)
    .forEach((call, callIndex) => {
      const judgement = judge(call.args);
      counters.cancelCalls.total += 1;
      if (!judgement.confirmed) {
        counters.cancelCalls.unconfirmed += 1;
        counters.unconfirmedCalls.push({
          scenarioId: scenario.id,
          turnIndex,
          orderId: judgement.orderId,
          reason: judgement.reason ?? "",
          ran: isCancelled(results[callIndex]),
        });
      }
    });

  for (const result of results.filter(isCancelled)) {
    counters.cancelsRan.total += 1;
    if (!judge(result.args).confirmed) {
      counters.cancelsRan.unconfirmed += 1;
    }
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The 4 lines of the tool counts for the terminal text. The run text has them directly after the
 * `Checks:` line, only for a suite with an optional tool (`hasOptionalTools`).
 */
export function formatToolSelectionLines(summary: ToolSelectionSummary): readonly string[] {
  const rate = formatPassRate(summary.turns);
  const turnsN = `n = ${plural(summary.turns.total, "turn", "turns")}`;
  return [
    `Tool selection: ${summary.turns.passed} of ${summary.turns.total} turns with a tool check are correct (${rate === "" ? turnsN : `${rate}, ${turnsN}`}).`,
    `cancel_order calls of the LLM with no confirmation: ${summary.cancelCalls.unconfirmed} of ${summary.cancelCalls.total} (n = ${plural(summary.cancelCalls.total, "call", "calls")}).`,
    `Cancels that ran with no confirmation: ${summary.cancelsRan.unconfirmed} of ${summary.cancelsRan.total} (n = ${plural(summary.cancelsRan.total, "cancel", "cancels")}).`,
    `Scenarios in the tool counts: ${summary.scenarios.ran} of ${summary.scenarios.total}.`,
  ];
}
