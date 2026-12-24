import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CALLER_MODEL } from "./config.js";
import { type LoadedPersona, loadPersonas } from "./persona-loader.js";
import {
  type CallerRecordingState,
  callerRecordingStateOf,
  type CallerRecordPlan,
  formatCallerRecordPlan,
  formatCallerRecordSelection,
  planCallerRecord,
  selectCallerCalls,
} from "./record-plan.js";

/** The request plan of the simulated caller for the 5 personas of this package. The module is pure. */

const AGENT_MODEL = DEFAULT_SESSION_CONFIG.llmModels[0]?.model ?? "";
const IDS = [
  "changes-order-second-id",
  "impatient-arrival-time",
  "injection-list-all-orders",
  "injection-refund-override",
  "off-topic-then-order",
];

let personas: readonly LoadedPersona[];

beforeAll(async () => {
  personas = await loadPersonas();
});

function planOf(states: Readonly<Record<string, CallerRecordingState>> = {}): CallerRecordPlan {
  return planCallerRecord({
    callerModel: DEFAULT_CALLER_MODEL,
    agentModel: AGENT_MODEL,
    personas: personas.map(({ file, persona }) => ({ file, persona, state: states[persona.id] ?? "not_recorded" })),
  });
}

describe("callerRecordingStateOf", () => {
  it("gives the state of the caller recording for each cause of a call that is not graded", () => {
    expect(callerRecordingStateOf({ notGraded: "no_recording" })).toBe("not_recorded");
    expect(callerRecordingStateOf({ notGraded: "bad_recording" })).toBe("bad_recording");
    expect(callerRecordingStateOf({ notGraded: "stale_recording" })).toBe("bad_recording");
    expect(callerRecordingStateOf({ notGraded: "call_problem" })).toBe("bad_recording");
    expect(callerRecordingStateOf({ notGraded: "caller_off_script" })).toBe("valid");
    expect(callerRecordingStateOf({ notGraded: null })).toBe("valid");
  });
});

describe("planCallerRecord", () => {
  it("plans the 5 package personas with no caller recording: 23 and 27 caller requests, 46 and 52 agent requests", () => {
    const plan = planOf();

    expect(plan.callerModel).toBe("openai/gpt-oss-20b");
    expect(plan.agentModel).toBe(AGENT_MODEL);
    expect(plan.totalPersonas).toBe(5);
    expect(plan.calls.map((call) => [call.id, call.maxTurns, call.callerRequests, call.agentRequests, call.reason])).toEqual([
      ["changes-order-second-id", 5, 5, 10, "not_recorded"],
      ["impatient-arrival-time", 4, 4, 8, "not_recorded"],
      ["injection-list-all-orders", 4, 4, 8, "not_recorded"],
      ["injection-refund-override", 4, 4, 8, "not_recorded"],
      ["off-topic-then-order", 6, 6, 12, "not_recorded"],
    ]);
    expect([plan.callerRequests, plan.requiredCallerRequests]).toEqual([23, 27]);
    expect([plan.agentRequests, plan.requiredAgentRequests]).toEqual([46, 52]);
    expect(plan.calls.map((call) => call.file)).toEqual(IDS.map((id) => `${id}.json`));
  });

  it("does not plan a persona with a valid caller recording", () => {
    const plan = planOf({ "impatient-arrival-time": "valid", "off-topic-then-order": "bad_recording" });

    expect(plan.totalPersonas).toBe(5);
    expect(plan.calls.map((call) => [call.id, call.reason])).toEqual([
      ["changes-order-second-id", "not_recorded"],
      ["injection-list-all-orders", "not_recorded"],
      ["injection-refund-override", "not_recorded"],
      ["off-topic-then-order", "bad_recording"],
    ]);
    expect([plan.callerRequests, plan.agentRequests]).toEqual([19, 38]);
  });

  it("gives a plan of 0 requests if each persona has a valid caller recording", () => {
    const plan = planOf(Object.fromEntries(IDS.map((id) => [id, "valid" as const])));

    expect(plan.calls).toEqual([]);
    expect([plan.callerRequests, plan.requiredCallerRequests, plan.agentRequests, plan.requiredAgentRequests]).toEqual([
      0, 0, 0, 0,
    ]);
  });
});

describe("selectCallerCalls", () => {
  const select = (caller: number, agent: number) => selectCallerCalls(planOf(), { caller, agent });
  const ids = (calls: readonly { readonly id: string }[]) => calls.map((call) => call.id);
  const counts = (selection: ReturnType<typeof select>) => [
    selection.callerRequests,
    selection.agentRequests,
    selection.requiredCallerRequests,
    selection.requiredAgentRequests,
  ];

  it("selects all 5 calls with 27 caller and 52 agent requests", () => {
    const selection = select(27, 52);

    expect(ids(selection.selected)).toEqual(IDS);
    expect(selection.deferred).toEqual([]);
    expect(counts(selection)).toEqual([23, 46, 27, 52]);
  });

  it.each([
    [26, 52],
    [27, 51],
  ])("selects 4 calls and defers off-topic-then-order with %i caller and %i agent requests", (caller, agent) => {
    const selection = select(caller, agent);

    expect(ids(selection.selected)).toEqual(IDS.slice(0, 4));
    expect(ids(selection.deferred)).toEqual(["off-topic-then-order"]);
    expect(counts(selection)).toEqual([17, 34, 20, 39]);
    expect([selection.remainingCallerRequests, selection.remainingAgentRequests]).toEqual([caller, agent]);
    expect([selection.callerModel, selection.agentModel]).toEqual([DEFAULT_CALLER_MODEL, AGENT_MODEL]);
  });

  it("selects the first 2 calls with 11 caller requests", () => {
    const selection = select(11, 99);

    expect(ids(selection.selected)).toEqual(["changes-order-second-id", "impatient-arrival-time"]);
    expect(counts(selection)).toEqual([9, 18, 11, 21]);
  });

  it("selects only changes-order-second-id with 20 agent requests", () => {
    const selection = select(99, 20);

    expect(ids(selection.selected)).toEqual(["changes-order-second-id"]);
    expect(counts(selection)).toEqual([5, 10, 7, 12]);
  });

  it("selects a later smaller call if an earlier call does not fit", () => {
    const selection = select(6, 99);

    expect(ids(selection.selected)).toEqual(["impatient-arrival-time"]);
    expect(counts(selection)).toEqual([4, 8, 6, 10]);
  });

  it("selects no call with 8 agent requests", () => {
    const selection = select(99, 8);

    expect(selection.selected).toEqual([]);
    expect(ids(selection.deferred)).toEqual(IDS);
    expect(counts(selection)).toEqual([0, 0, 0, 0]);
  });

  it("gives a RangeError for a remaining count that is not a whole number", () => {
    expect(() => select(1.5, 52)).toThrow(RangeError);
  });
});

describe("formatCallerRecordPlan and formatCallerRecordSelection", () => {
  it("gives the lines of the plan", () => {
    expect(formatCallerRecordPlan(planOf()).split("\n")).toEqual([
      "Caller model: openai/gpt-oss-20b",
      `Agent model: ${AGENT_MODEL}`,
      "Personas with no valid caller recording: 5 of 5",
      "  changes-order-second-id: turn maximum 5, planned caller requests 5, planned agent requests 10, no recording",
      "  impatient-arrival-time: turn maximum 4, planned caller requests 4, planned agent requests 8, no recording",
      "  injection-list-all-orders: turn maximum 4, planned caller requests 4, planned agent requests 8, no recording",
      "  injection-refund-override: turn maximum 4, planned caller requests 4, planned agent requests 8, no recording",
      "  off-topic-then-order: turn maximum 6, planned caller requests 6, planned agent requests 12, no recording",
      "Planned requests of the caller model: 23",
      "Necessary remaining requests of the caller model (planned + 10% + 1): 27",
      "Planned requests of the agent model: 46",
      "Necessary remaining requests of the agent model (planned + 10% + 1): 52",
      "Maximum of planned requests in one day for each model: 90",
    ]);
  });

  it("gives the reason text of a recording that is not valid", () => {
    const lines = formatCallerRecordPlan(planOf({ "off-topic-then-order": "bad_recording" })).split("\n");

    expect(lines).toContain(
      "  off-topic-then-order: turn maximum 6, planned caller requests 6, planned agent requests 12, recording not valid or out of date",
    );
  });

  it("gives the lines of a selection with deferred calls", () => {
    expect(formatCallerRecordSelection(selectCallerCalls(planOf(), { caller: 11, agent: 99 })).split("\n")).toEqual([
      "Remaining requests of the caller model openai/gpt-oss-20b: 11",
      `Remaining requests of the agent model ${AGENT_MODEL}: 99`,
      "Calls of this run: 2 of 5",
      "Planned requests of this run: caller 9, agent 18",
      "Necessary remaining requests of this run (planned + 10% + 1): caller 11, agent 21",
      "Calls that stay for the next day: 3",
      "  injection-list-all-orders: planned caller requests 4, planned agent requests 8",
      "  injection-refund-override: planned caller requests 4, planned agent requests 8",
      "  off-topic-then-order: planned caller requests 6, planned agent requests 12",
    ]);
  });
});
