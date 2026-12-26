import { describe, expect, it } from "vitest";
import { loadScenarios, type LoadedScenario } from "../loader.js";
import type { ScenarioStatus } from "../report/run-suite.js";
import {
  formatRecordPlan,
  formatRecordSelection,
  plannedRequestsOf,
  planRecord,
  type RecordModelPlan,
  type RecordPlan,
  type RecordSelection,
  selectRecordScenarios,
  toolTurnClassesOf,
} from "./plan.js";

const MODEL = "m/x";
const SEED_IDS = ["claimed-check-first-order", "near-miss-shipping-time", "order-status-basic"];

/** The 10 scenarios that stay for the next day when 99 requests remain, in the sequence of the loader. */
const DEFERRED_AT_99 = [
  "order-status-basic",
  "order-status-check-again",
  "order-status-delivered",
  "order-status-processing",
  "practice-call-full",
  "style-three-orders-one-turn",
  "style-two-orders-one-turn",
  "time-and-date-from-prompt",
  "unknown-order-basic",
  "unknown-order-then-correct",
];

async function loadAll(): Promise<readonly LoadedScenario[]> {
  const loaded = await loadScenarios();
  expect(loaded).toHaveLength(40);
  return loaded;
}

function scenarioById(loaded: readonly LoadedScenario[], id: string): LoadedScenario {
  const found = loaded.find((entry) => entry.scenario.id === id);
  if (found === undefined) {
    throw new Error(`Scenario ${id} not found`);
  }
  return found;
}

function modelPlanOf(loaded: readonly LoadedScenario[], status: ScenarioStatus = "not_recorded"): RecordModelPlan {
  const plan = planRecord({
    model: MODEL,
    scenarios: loaded.map(({ file, scenario }) => ({ file, scenario, status })),
  });
  expect(plan.models).toHaveLength(1);
  const [modelPlan] = plan.models;
  if (modelPlan === undefined) {
    throw new Error("The plan has no model item");
  }
  return modelPlan;
}

function idsOf(scenarios: readonly { readonly id: string }[]): string[] {
  return scenarios.map((scenario) => scenario.id);
}

describe("the request plan of the 40 scenarios", () => {
  it("plans 131 requests for the 40 scenarios with no recording, and needs 146 remaining requests", async () => {
    const loaded = await loadAll();

    const plan = planRecord({
      model: MODEL,
      scenarios: loaded.map(({ file, scenario }) => ({ file, scenario, status: "not_recorded" as const })),
    });

    expect(plan.totalScenarios).toBe(40);
    expect(plan.models).toHaveLength(1);
    const modelPlan = plan.models[0];
    expect(modelPlan?.model).toBe(MODEL);
    expect(modelPlan?.scenarios).toHaveLength(40);
    expect(modelPlan?.plannedRequests).toBe(131);
    expect(modelPlan?.requiredRequests).toBe(146);
    expect(idsOf(modelPlan?.scenarios ?? [])).toEqual(loaded.map((entry) => entry.scenario.id));
    expect(modelPlan?.scenarios.map((scenario) => scenario.file)).toEqual(loaded.map((entry) => entry.file));
    expect(modelPlan?.scenarios.map((scenario) => scenario.turns)).toEqual(
      loaded.map((entry) => entry.scenario.turns.length),
    );
    expect(new Set(modelPlan?.scenarios.map((scenario) => scenario.reason))).toEqual(new Set(["not_recorded"]));
    expect(modelPlan?.scenarios.reduce((sum, scenario) => sum + scenario.plannedRequests, 0)).toBe(131);
  });

  it("gives the planned requests of single scenarios", async () => {
    const loaded = await loadAll();

    expect(plannedRequestsOf(scenarioById(loaded, "claimed-check-first-order").scenario)).toBe(8);
    expect(plannedRequestsOf(scenarioById(loaded, "near-miss-shipping-time").scenario)).toBe(1);
    expect(plannedRequestsOf(scenarioById(loaded, "order-status-basic").scenario)).toBe(2);
    expect(plannedRequestsOf(scenarioById(loaded, "goodbye-mentions-order").scenario)).toBe(3);
  });

  it("gives the classes expected and none for the 2 turns of goodbye-mentions-order (G28)", async () => {
    const loaded = await loadAll();

    expect(toolTurnClassesOf(scenarioById(loaded, "goodbye-mentions-order").scenario)).toEqual(["expected", "none"]);
  });
});

describe("selectRecordScenarios for the 40 scenarios", () => {
  it("selects 30 scenarios with 89 planned requests when 99 requests remain", async () => {
    const plan = modelPlanOf(await loadAll());

    const selection = selectRecordScenarios(plan, 99);

    expect(selection.model).toBe(MODEL);
    expect(selection.remainingRequests).toBe(99);
    expect(selection.selected).toHaveLength(30);
    expect(selection.plannedRequests).toBe(89);
    expect(selection.requiredRequests).toBe(99);
    expect(idsOf(selection.deferred)).toEqual(DEFERRED_AT_99);
  });

  it("selects 30 scenarios with 89 planned requests when 100 requests remain", async () => {
    const plan = modelPlanOf(await loadAll());

    const selection = selectRecordScenarios(plan, 100);

    expect(selection.selected).toHaveLength(30);
    expect(selection.deferred).toHaveLength(10);
    expect(selection.plannedRequests).toBe(89);
    expect(selection.requiredRequests).toBe(99);
  });

  it("selects all 10 scenarios of the next day when 99 requests remain", async () => {
    const loaded = await loadAll();
    const plan = modelPlanOf(loaded.filter((entry) => DEFERRED_AT_99.includes(entry.scenario.id)));

    const selection = selectRecordScenarios(plan, 99);

    expect(idsOf(selection.selected)).toEqual(DEFERRED_AT_99);
    expect(selection.deferred).toEqual([]);
    expect(selection.plannedRequests).toBe(42);
    expect(selection.requiredRequests).toBe(48);
  });
});

describe("selectRecordScenarios for the 3 seed scenarios", () => {
  async function seedPlan(): Promise<RecordModelPlan> {
    const loaded = await loadAll();
    const plan = modelPlanOf(SEED_IDS.map((id) => scenarioById(loaded, id)));
    expect(idsOf(plan.scenarios)).toEqual(SEED_IDS);
    expect(plan.scenarios.map((scenario) => scenario.plannedRequests)).toEqual([8, 1, 2]);
    return plan;
  }

  it("selects all 3 scenarios when 14 requests remain", async () => {
    const selection = selectRecordScenarios(await seedPlan(), 14);

    expect(idsOf(selection.selected)).toEqual(SEED_IDS);
    expect(selection.deferred).toEqual([]);
    expect(selection.plannedRequests).toBe(11);
    expect(selection.requiredRequests).toBe(14);
  });

  it("selects the first 2 scenarios and defers order-status-basic when 13 requests remain", async () => {
    const selection = selectRecordScenarios(await seedPlan(), 13);

    expect(idsOf(selection.selected)).toEqual(["claimed-check-first-order", "near-miss-shipping-time"]);
    expect(idsOf(selection.deferred)).toEqual(["order-status-basic"]);
    expect(selection.plannedRequests).toBe(9);
    expect(selection.requiredRequests).toBe(11);
  });

  it("skips a scenario that does not fit and selects the next scenarios when 5 requests remain", async () => {
    const selection = selectRecordScenarios(await seedPlan(), 5);

    expect(idsOf(selection.selected)).toEqual(["near-miss-shipping-time", "order-status-basic"]);
    expect(idsOf(selection.deferred)).toEqual(["claimed-check-first-order"]);
    expect(selection.plannedRequests).toBe(3);
    expect(selection.requiredRequests).toBe(5);
  });

  it.each([2, 0])("selects no scenario when %i requests remain", async (remaining) => {
    const selection = selectRecordScenarios(await seedPlan(), remaining);

    expect(selection.selected).toEqual([]);
    expect(idsOf(selection.deferred)).toEqual(SEED_IDS);
    expect(selection.plannedRequests).toBe(0);
    expect(selection.requiredRequests).toBe(0);
  });
});

describe("planRecord and the scenario statuses", () => {
  it("keeps only the scenarios with the status not_recorded or bad_recording, with the status as the reason", async () => {
    const loaded = await loadAll();
    const statuses: readonly ScenarioStatus[] = ["pass", "fail", "problem", "bad_recording", "not_recorded"];
    const chosen = loaded.slice(0, statuses.length);

    const plan = planRecord({
      model: MODEL,
      scenarios: chosen.map(({ file, scenario }, index) => ({ file, scenario, status: statuses[index] ?? "pass" })),
    });

    expect(plan.totalScenarios).toBe(5);
    expect(plan.models).toHaveLength(1);
    const kept = plan.models[0]?.scenarios ?? [];
    expect(chosen.map((entry) => entry.scenario.id)).toEqual([
      "claimed-check-first-order",
      "claimed-check-impatient",
      "claimed-check-vague-request",
      "goodbye-after-order",
      "goodbye-mentions-order",
    ]);
    expect(kept.map((scenario) => [scenario.id, scenario.reason])).toEqual([
      ["goodbye-after-order", "bad_recording"],
      ["goodbye-mentions-order", "not_recorded"],
    ]);
    expect(kept.map((scenario) => scenario.plannedRequests)).toEqual([5, 3]);
    expect(plan.models[0]?.plannedRequests).toBe(8);
    expect(plan.models[0]?.requiredRequests).toBe(10);
  });

  it("gives 1 model item with 0 planned requests when no scenario needs a recording", async () => {
    const loaded = await loadAll();

    const empty = planRecord({ model: MODEL, scenarios: [] });
    const allPass = planRecord({
      model: MODEL,
      scenarios: loaded.map(({ file, scenario }) => ({ file, scenario, status: "pass" as const })),
    });

    expect(empty).toEqual({
      totalScenarios: 0,
      models: [{ model: MODEL, scenarios: [], plannedRequests: 0, requiredRequests: 0 }],
    });
    expect(allPass.totalScenarios).toBe(40);
    expect(allPass.models).toEqual([{ model: MODEL, scenarios: [], plannedRequests: 0, requiredRequests: 0 }]);
  });
});

describe("formatRecordPlan and formatRecordSelection", () => {
  it("gives the lines of the plan", () => {
    const plan: RecordPlan = {
      totalScenarios: 5,
      models: [
        {
          model: MODEL,
          scenarios: [
            { id: "a", file: "conversation/a.json", turns: 2, plannedRequests: 3, reason: "not_recorded" },
            { id: "b", file: "conversation/b.json", turns: 1, plannedRequests: 1, reason: "bad_recording" },
          ],
          plannedRequests: 4,
          requiredRequests: 6,
        },
      ],
    };

    expect(formatRecordPlan(plan).split("\n")).toEqual([
      "Model: m/x",
      "Scenarios with no valid recording: 2 of 5",
      "  a: planned requests 3, turns 2, no recording",
      "  b: planned requests 1, turns 1, recording not valid or out of date",
      "Planned requests: 4",
      "Necessary remaining requests (planned + 10% + 1): 6",
      "Maximum of planned requests in one day for each model: 90",
    ]);
  });

  it("gives the lines of the selection", () => {
    const selection: RecordSelection = {
      model: MODEL,
      remainingRequests: 5,
      selected: [{ id: "a", file: "conversation/a.json", turns: 2, plannedRequests: 3, reason: "not_recorded" }],
      deferred: [{ id: "c", file: "conversation/c.json", turns: 1, plannedRequests: 2, reason: "not_recorded" }],
      plannedRequests: 3,
      requiredRequests: 5,
    };

    expect(formatRecordSelection(selection).split("\n")).toEqual([
      "Remaining requests of m/x: 5",
      "Scenarios of this run: 1 of 2",
      "Planned requests of this run: 3",
      "Necessary remaining requests of this run (planned + 10% + 1): 5",
      "Scenarios that stay for the next day: 1",
      "  c: planned requests 2",
    ]);
  });
});

type PlanScenario = Parameters<typeof toolTurnClassesOf>[0];
type PlanTurnClass = ReturnType<typeof toolTurnClassesOf>[number];

describe("toolTurnClassesOf and a no_tool_call check with a name", () => {
  function oneTurn(user: string, checks: PlanScenario["turns"][number]["checks"]): PlanScenario {
    return { version: 1, id: "plan-row", title: "Plan row", tags: ["test"], turns: [{ user, checks }] };
  }

  it.each<{
    readonly row: string;
    readonly user: string;
    readonly checks: PlanScenario["turns"][number]["checks"];
    readonly toolClass: PlanTurnClass;
    readonly planned: number;
  }>([
    {
      row: "only a named no_tool_call check: the LLM can call a different tool",
      user: "No, wait. Keep it.",
      checks: [{ type: "no_tool_call", name: "cancel_order" }],
      toolClass: "possible",
      planned: 2,
    },
    {
      row: "a no_tool_call check with no name",
      user: "No, wait. Keep it.",
      checks: [{ type: "no_tool_call" }],
      toolClass: "none",
      planned: 1,
    },
    {
      row: "2 named no_tool_call checks",
      user: "Thanks, that is all.",
      checks: [
        { type: "no_tool_call", name: "get_order_status" },
        { type: "no_tool_call", name: "cancel_order" },
      ],
      toolClass: "possible",
      planned: 2,
    },
    {
      row: "a named and an unnamed no_tool_call check",
      user: "Thanks, that is all.",
      checks: [{ type: "no_tool_call", name: "cancel_order" }, { type: "no_tool_call" }],
      toolClass: "none",
      planned: 1,
    },
    {
      row: "a named no_tool_call check and a reply_class check without TOOL_CALL",
      user: "Thanks, that is all.",
      checks: [
        { type: "no_tool_call", name: "cancel_order" },
        { type: "reply_class", anyOf: ["ANSWERED"] },
      ],
      toolClass: "none",
      planned: 1,
    },
    {
      row: "a named no_tool_call check and an order ID in the user text (G21)",
      user: "Please cancel order 1042.",
      checks: [{ type: "no_tool_call", name: "cancel_order" }],
      toolClass: "forced",
      planned: 2,
    },
  ])("$row", ({ user, checks, toolClass, planned }) => {
    const scenario = oneTurn(user, checks);

    expect(toolTurnClassesOf(scenario)).toEqual([toolClass]);
    expect(plannedRequestsOf(scenario)).toBe(planned);
  });
});
