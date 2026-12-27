import {
  checkRequestBudget,
  MAX_PLANNED_REQUESTS_PER_DAY,
  REQUEST_MARGIN_PERCENT,
  requiredRequests,
} from "../judge/budget.js";
import type { Persona } from "./persona.js";
import type { CallerCallSummary } from "./summary.js";

/**
 * The request plan of a record run of the simulated caller (`pnpm eval record --caller`, ROADMAP
 * section 5.4). A simulated call sends requests to 2 models: the caller model and the agent model
 * under test. The plan counts the requests of each model. This module is pure: it reads no file,
 * makes no request and uses no clock. The budget rule is in ../judge/budget.ts.
 */

/** The reason to record a call. */
export type CallerRecordReason = "not_recorded" | "bad_recording";

/** The state of the caller recording of a persona. Only a persona with the state `valid` is not in the plan. */
export type CallerRecordingState = "valid" | CallerRecordReason;

/**
 * Gives the state of the caller recording of a call of the last replay run (`callerSuite`):
 * - `no_recording`: `not_recorded`.
 * - `bad_recording`, `stale_recording` and `call_problem`: `bad_recording` (record the call again).
 * - Each other call (a graded call, or a call where the caller did not follow the persona): `valid`.
 */
export function callerRecordingStateOf(call: Pick<CallerCallSummary, "notGraded">): CallerRecordingState {
  switch (call.notGraded) {
    case "no_recording":
      return "not_recorded";
    case "bad_recording":
    case "stale_recording":
    case "call_problem":
      return "bad_recording";
    default:
      return "valid";
  }
}

export interface CallerRecordPlanCall {
  readonly id: string;
  /** The persona file, relative to the persona directory. */
  readonly file: string;
  readonly maxTurns: number;
  /** The planned requests of the caller model: 1 for each turn. */
  readonly callerRequests: number;
  /** The planned requests of the agent model: 2 for each turn, because each turn can have a tool call. */
  readonly agentRequests: number;
  readonly reason: CallerRecordReason;
}

export interface CallerRecordPlan {
  readonly callerModel: string;
  readonly agentModel: string;
  /** The number of personas of the input, with a valid recording or not. */
  readonly totalPersonas: number;
  /** The personas with no valid caller recording, in the input sequence. */
  readonly calls: readonly CallerRecordPlanCall[];
  readonly callerRequests: number;
  readonly agentRequests: number;
  readonly requiredCallerRequests: number;
  readonly requiredAgentRequests: number;
}

export interface CallerRecordPlanInput {
  readonly callerModel: string;
  readonly agentModel: string;
  readonly personas: readonly {
    readonly file: string;
    readonly persona: Persona;
    readonly state: CallerRecordingState;
  }[];
}

/** The planned caller requests of one call: 1 for each turn. */
export const CALLER_REQUESTS_PER_TURN = 1;
/** The planned agent requests of one call: 2 for each turn (a turn can have a tool call and its follow-up). */
export const AGENT_REQUESTS_PER_TURN = 2;

function sums(calls: readonly CallerRecordPlanCall[]): { readonly caller: number; readonly agent: number } {
  return calls.reduce(
    (sum, call) => ({ caller: sum.caller + call.callerRequests, agent: sum.agent + call.agentRequests }),
    { caller: 0, agent: 0 },
  );
}

/**
 * Gives the plan of a record run of the simulated caller: the personas with no valid caller
 * recording, in the input sequence, and the planned requests of each model. A call has a maximum
 * of `maxTurns` caller requests: a call that ends before the turn maximum has 1 more caller request
 * than turns (the caller says that it is done), and a call at the turn maximum has 1 for each turn.
 * Retries, failovers and a second tool call in a follow-up request are not in the plan.
 */
export function planCallerRecord(input: CallerRecordPlanInput): CallerRecordPlan {
  const calls: CallerRecordPlanCall[] = [];
  for (const { file, persona, state } of input.personas) {
    if (state === "valid") {
      continue;
    }
    calls.push({
      id: persona.id,
      file,
      maxTurns: persona.maxTurns,
      callerRequests: CALLER_REQUESTS_PER_TURN * persona.maxTurns,
      agentRequests: AGENT_REQUESTS_PER_TURN * persona.maxTurns,
      reason: state,
    });
  }
  const total = sums(calls);
  return {
    callerModel: input.callerModel,
    agentModel: input.agentModel,
    totalPersonas: input.personas.length,
    calls,
    callerRequests: total.caller,
    agentRequests: total.agent,
    requiredCallerRequests: requiredRequests(total.caller),
    requiredAgentRequests: requiredRequests(total.agent),
  };
}

export interface CallerRecordSelection {
  readonly callerModel: string;
  readonly agentModel: string;
  /** `null`: the caller model has no daily limit (the local provider). */
  readonly remainingCallerRequests: number | null;
  readonly remainingAgentRequests: number;
  readonly selected: readonly CallerRecordPlanCall[];
  readonly deferred: readonly CallerRecordPlanCall[];
  readonly callerRequests: number;
  readonly agentRequests: number;
  readonly requiredCallerRequests: number;
  readonly requiredAgentRequests: number;
}

/**
 * Selects the calls of the plan that fit in the remaining requests of the 2 models, in the plan
 * sequence. A call is selected only if `checkRequestBudget` passes for the caller model and for the
 * agent model with the call added. A call that does not fit stays for the next day, and a later
 * smaller call can still fit. A count that is not a whole number of 0 or more gives a RangeError.
 * A `caller` of `null` is no limit for the caller model (the local provider): only the agent model
 * limits the selection.
 */
export function selectCallerCalls(
  plan: CallerRecordPlan,
  remaining: { readonly caller: number | null; readonly agent: number },
): CallerRecordSelection {
  const selected: CallerRecordPlanCall[] = [];
  const deferred: CallerRecordPlanCall[] = [];
  let caller = 0;
  let agent = 0;
  for (const call of plan.calls) {
    const callerFits =
      remaining.caller === null || checkRequestBudget(caller + call.callerRequests, remaining.caller).ok;
    const agentFits = checkRequestBudget(agent + call.agentRequests, remaining.agent).ok;
    if (callerFits && agentFits) {
      selected.push(call);
      caller += call.callerRequests;
      agent += call.agentRequests;
    } else {
      deferred.push(call);
    }
  }
  return {
    callerModel: plan.callerModel,
    agentModel: plan.agentModel,
    remainingCallerRequests: remaining.caller,
    remainingAgentRequests: remaining.agent,
    selected,
    deferred,
    callerRequests: caller,
    agentRequests: agent,
    requiredCallerRequests: requiredRequests(caller),
    requiredAgentRequests: requiredRequests(agent),
  };
}

const REASON_TEXT: Readonly<Record<CallerRecordReason, string>> = {
  not_recorded: "no recording",
  bad_recording: "recording not valid or out of date",
};

const MARGIN_TEXT = `planned + ${REQUEST_MARGIN_PERCENT}% + 1`;

/** Gives the lines of the plan of a record run of the simulated caller. */
export function formatCallerRecordPlan(plan: CallerRecordPlan): string {
  return [
    `Caller model: ${plan.callerModel}`,
    `Agent model: ${plan.agentModel}`,
    `Personas with no valid caller recording: ${plan.calls.length} of ${plan.totalPersonas}`,
    ...plan.calls.map(
      (call) =>
        `  ${call.id}: turn maximum ${call.maxTurns}, planned caller requests ${call.callerRequests}, planned agent requests ${call.agentRequests}, ${REASON_TEXT[call.reason]}`,
    ),
    `Planned requests of the caller model: ${plan.callerRequests}`,
    `Necessary remaining requests of the caller model (${MARGIN_TEXT}): ${plan.requiredCallerRequests}`,
    `Planned requests of the agent model: ${plan.agentRequests}`,
    `Necessary remaining requests of the agent model (${MARGIN_TEXT}): ${plan.requiredAgentRequests}`,
    `Maximum of planned requests in one day for each model: ${MAX_PLANNED_REQUESTS_PER_DAY}`,
  ].join("\n");
}

/** Gives the lines of the selection of one record run of the simulated caller. */
export function formatCallerRecordSelection(selection: CallerRecordSelection): string {
  const total = selection.selected.length + selection.deferred.length;
  return [
    `Remaining requests of the caller model ${selection.callerModel}: ${selection.remainingCallerRequests ?? "no limit (local server)"}`,
    `Remaining requests of the agent model ${selection.agentModel}: ${selection.remainingAgentRequests}`,
    `Calls of this run: ${selection.selected.length} of ${total}`,
    `Planned requests of this run: caller ${selection.callerRequests}, agent ${selection.agentRequests}`,
    `Necessary remaining requests of this run (${MARGIN_TEXT}): caller ${selection.requiredCallerRequests}, agent ${selection.requiredAgentRequests}`,
    `Calls that stay for the next day: ${selection.deferred.length}`,
    ...selection.deferred.map(
      (call) => `  ${call.id}: planned caller requests ${call.callerRequests}, planned agent requests ${call.agentRequests}`,
    ),
  ].join("\n");
}
