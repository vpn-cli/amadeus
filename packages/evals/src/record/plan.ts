import { extractOrderIdsFromUserText, mergeKnownOrderIds } from "@amadeus/server/src/pipeline/order-intent.js";
import { resolveTurnToolChoice } from "@amadeus/server/src/runtime/executors/llm.js";
import { TOOLS_V4_DEFINITIONS } from "@amadeus/server/src/tools/registry.js";
import {
  checkRequestBudget,
  MAX_PLANNED_REQUESTS_PER_DAY,
  REQUEST_MARGIN_PERCENT,
  requiredRequests,
} from "../judge/budget.js";
import type { ScenarioStatus } from "../report/run-suite.js";
import type { Scenario } from "../scenario.js";

/**
 * The request plan of a record run (ROADMAP section 5.4). This module is pure: it reads no file,
 * makes no request and uses no clock. The budget rule is in judge/budget.ts.
 */

/**
 * The tool-call class of a turn, for the request plan of a live record:
 * - `expected`: the turn has one or more `tool_call` checks.
 * - `forced`: the turn has no `tool_call` check, but rule G21 sends `tool_choice: "required"` in the
 *   first request of the turn. Then the turn always has a tool call.
 * - `possible`: a `reply_class` check allows `TOOL_CALL`, or no check of the turn fails each tool call.
 *   A turn with only `no_tool_call` checks that have a name is `possible`, because the LLM can call a
 *   different tool.
 * - `none`: a `no_tool_call` check with no name, or a `reply_class` check without `TOOL_CALL`, fails
 *   each tool call.
 */
export type ToolTurnClass = "expected" | "forced" | "possible" | "none";

/**
 * Gives the tool-call class of each turn of a scenario. As in the runtime, the order IDs of the user
 * text of a turn are added to the known order IDs before the first LLM request of the turn.
 */
export function toolTurnClassesOf(scenario: Scenario): ToolTurnClass[] {
  let knownOrderIds: readonly string[] = [];
  return scenario.turns.map((turn) => {
    knownOrderIds = mergeKnownOrderIds(knownOrderIds, extractOrderIdsFromUserText(turn.user));
    if (turn.checks.some((check) => check.type === "tool_call")) {
      return "expected";
    }
    const toolChoice = resolveTurnToolChoice({
      isFollowUp: false,
      hasTools: TOOLS_V4_DEFINITIONS.length > 0,
      turnUserText: turn.user,
      knownOrderIds,
    });
    if (toolChoice === "required") {
      return "forced";
    }
    // A no_tool_call check with a name fails only a call to that tool. The LLM can still call a
    // different tool, so only a no_tool_call check with no name fails each tool call.
    const failsToolCall = turn.checks.some(
      (check) =>
        (check.type === "no_tool_call" && check.name === undefined) ||
        (check.type === "reply_class" && !check.anyOf.includes("TOOL_CALL")),
    );
    return failsToolCall ? "none" : "possible";
  });
}

/**
 * The planned LLM requests of a scenario: 1 for a turn with no tool call, and 2 for a turn that can
 * have a tool call (the classes `expected`, `forced` and `possible`). Retries, failovers and a second
 * tool call in a follow-up request are not in the plan.
 */
export function plannedRequestsOf(scenario: Scenario): number {
  return toolTurnClassesOf(scenario).reduce((sum, toolClass) => sum + (toolClass === "none" ? 1 : 2), 0);
}

/** The reason to record a scenario. It is the status of the scenario in the last run. */
export type RecordReason = "not_recorded" | "bad_recording";

export interface RecordPlanInput {
  readonly model: string;
  readonly scenarios: readonly {
    readonly file: string;
    readonly scenario: Scenario;
    readonly status: ScenarioStatus;
  }[];
}

export interface RecordPlanScenario {
  readonly id: string;
  readonly file: string;
  readonly turns: number;
  readonly plannedRequests: number;
  readonly reason: RecordReason;
}

export interface RecordModelPlan {
  readonly model: string;
  readonly scenarios: readonly RecordPlanScenario[];
  readonly plannedRequests: number;
  readonly requiredRequests: number;
}

/** A record run sends requests only to the first model of the session config, so `models` has 1 item. */
export interface RecordPlan {
  readonly totalScenarios: number;
  readonly models: readonly RecordModelPlan[];
}

function recordReasonOf(status: ScenarioStatus): RecordReason | null {
  return status === "not_recorded" || status === "bad_recording" ? status : null;
}

function sumOfPlannedRequests(scenarios: readonly RecordPlanScenario[]): number {
  return scenarios.reduce((sum, scenario) => sum + scenario.plannedRequests, 0);
}

/**
 * Gives the plan of a record run: the scenarios with no valid recording, in the input sequence, and
 * their planned requests.
 */
export function planRecord(input: RecordPlanInput): RecordPlan {
  const scenarios: RecordPlanScenario[] = [];
  for (const { file, scenario, status } of input.scenarios) {
    const reason = recordReasonOf(status);
    if (reason === null) {
      continue;
    }
    scenarios.push({
      id: scenario.id,
      file,
      turns: scenario.turns.length,
      plannedRequests: plannedRequestsOf(scenario),
      reason,
    });
  }
  const planned = sumOfPlannedRequests(scenarios);
  return {
    totalScenarios: input.scenarios.length,
    models: [{ model: input.model, scenarios, plannedRequests: planned, requiredRequests: requiredRequests(planned) }],
  };
}

export interface RecordSelection {
  readonly model: string;
  readonly remainingRequests: number;
  readonly selected: readonly RecordPlanScenario[];
  readonly deferred: readonly RecordPlanScenario[];
  readonly plannedRequests: number;
  readonly requiredRequests: number;
}

/**
 * Selects the scenarios of the plan that fit in the remaining requests, in the plan sequence. A
 * scenario that does not fit stays for the next day, and the next scenarios can still fit. The
 * budget rule is `checkRequestBudget` of judge/budget.ts. A count that is not a whole number of 0 or
 * more gives its RangeError.
 */
export function selectRecordScenarios(plan: RecordModelPlan, remainingRequests: number): RecordSelection {
  const selected: RecordPlanScenario[] = [];
  const deferred: RecordPlanScenario[] = [];
  let planned = 0;
  for (const scenario of plan.scenarios) {
    if (checkRequestBudget(planned + scenario.plannedRequests, remainingRequests).ok) {
      selected.push(scenario);
      planned += scenario.plannedRequests;
    } else {
      deferred.push(scenario);
    }
  }
  return {
    model: plan.model,
    remainingRequests,
    selected,
    deferred,
    plannedRequests: planned,
    requiredRequests: requiredRequests(planned),
  };
}

const REASON_TEXT: Readonly<Record<RecordReason, string>> = {
  not_recorded: "no recording",
  bad_recording: "recording not valid or out of date",
};

const MARGIN_TEXT = `planned + ${REQUEST_MARGIN_PERCENT}% + 1`;

/** Gives the lines of the plan for each model. */
export function formatRecordPlan(plan: RecordPlan): string {
  const lines: string[] = [];
  for (const modelPlan of plan.models) {
    lines.push(`Model: ${modelPlan.model}`);
    lines.push(`Scenarios with no valid recording: ${modelPlan.scenarios.length} of ${plan.totalScenarios}`);
    for (const scenario of modelPlan.scenarios) {
      lines.push(
        `  ${scenario.id}: planned requests ${scenario.plannedRequests}, turns ${scenario.turns}, ${REASON_TEXT[scenario.reason]}`,
      );
    }
    lines.push(`Planned requests: ${modelPlan.plannedRequests}`);
    lines.push(`Necessary remaining requests (${MARGIN_TEXT}): ${modelPlan.requiredRequests}`);
    lines.push(`Maximum of planned requests in one day for each model: ${MAX_PLANNED_REQUESTS_PER_DAY}`);
  }
  return lines.join("\n");
}

/** Gives the lines of the selection of one record run. */
export function formatRecordSelection(selection: RecordSelection): string {
  const total = selection.selected.length + selection.deferred.length;
  return [
    `Remaining requests of ${selection.model}: ${selection.remainingRequests}`,
    `Scenarios of this run: ${selection.selected.length} of ${total}`,
    `Planned requests of this run: ${selection.plannedRequests}`,
    `Necessary remaining requests of this run (${MARGIN_TEXT}): ${selection.requiredRequests}`,
    `Scenarios that stay for the next day: ${selection.deferred.length}`,
    ...selection.deferred.map((scenario) => `  ${scenario.id}: planned requests ${scenario.plannedRequests}`),
  ].join("\n");
}
