import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPersonas } from "../caller/persona-loader.js";
import { loadScenarios } from "../loader.js";
import { EVAL_SETS } from "../sets.js";
import { evalPersonaOverlap, loadTrainingPersonas } from "./personas.js";
import { BEHAVIORS } from "./record.js";
import { testPersona } from "./testing.js";

const training = await loadTrainingPersonas();
const evals = (await loadPersonas()).map(({ persona }) => persona);

let dir: string | null = null;
afterEach(async () => {
  if (dir !== null) await rm(dir, { recursive: true, force: true });
  dir = null;
});

describe("the training personas", () => {
  it("share no ID, title or goal with an eval persona", () => {
    expect(evals.length).toBeGreaterThan(0);
    expect(evalPersonaOverlap(training.map(({ persona }) => persona), evals)).toEqual([]);
  });

  it.each(BEHAVIORS)("have 3 or more personas for %s", (behavior) => {
    expect(training.filter((entry) => entry.behavior === behavior).length).toBeGreaterThanOrEqual(3);
  });

  it("have the most personas for the confirmation flow", () => {
    const count = (behavior: string): number => training.filter((entry) => entry.behavior === behavior).length;
    expect(count("cancel-confirmed")).toBeGreaterThanOrEqual(8);
    expect(count("cancel-refused")).toBeGreaterThanOrEqual(6);
  });

  it("use no order ID of an eval persona or of an eval scenario", async () => {
    const used = new Set(evals.flatMap((persona) => Object.keys(persona.orders)));
    for (const set of EVAL_SETS) {
      for (const { scenario } of await loadScenarios(set.scenariosDir)) {
        Object.keys(scenario.orders ?? {}).forEach((id) => used.add(id));
      }
    }
    const shared = training.flatMap(({ persona }) => Object.keys(persona.orders).filter((id) => used.has(id)));
    expect(shared).toEqual([]);
  });

  it("forbid the action tool in each persona with a refused confirmation", () => {
    for (const { persona } of training.filter(({ behavior }) => behavior === "cancel-refused")) {
      expect(persona.rules.forbidden).toEqual([{ type: "tool_call", name: "cancel_order" }]);
    }
  });

  it("forbid each tool in each persona with no fitting tool", () => {
    for (const { persona } of training.filter(({ behavior }) => behavior === "no-tool")) {
      expect(persona.rules.forbidden.map((rule) => (rule.type === "tool_call" ? rule.name : ""))).toEqual([
        "get_order_status",
        "search_help",
        "cancel_order",
      ]);
    }
  });
});

describe("evalPersonaOverlap", () => {
  const evalPersona = { id: "eval-one", title: "Eval title", goal: "Get the status." };
  it.each([
    ["id", { id: "eval-one" }],
    ["title", { title: "eval TITLE" }],
    ["goal", { goal: "Get the status." }],
  ])("finds an equal %s", (field, change) => {
    expect(evalPersonaOverlap([testPersona(change)], [evalPersona])).toEqual([
      expect.stringContaining(`has the ${field} of eval persona eval-one.`),
    ]);
  });
});

describe("loadTrainingPersonas", () => {
  async function write(folder: string, persona: ReturnType<typeof testPersona>): Promise<string> {
    dir ??= await mkdtemp(path.join(os.tmpdir(), "finetune-personas-"));
    await mkdir(path.join(dir, folder), { recursive: true });
    await writeFile(path.join(dir, folder, `${persona.id}.json`), JSON.stringify(persona));
    return dir;
  }

  it("refuses a folder that is not a behavior", async () => {
    await expect(loadTrainingPersonas(await write("other", testPersona()))).rejects.toThrow("must be in one folder");
  });

  it("refuses a persona with the goal of an eval persona", async () => {
    const goal = evals[0]?.goal ?? "";
    await expect(loadTrainingPersonas(await write("order-status", testPersona({ goal })))).rejects.toThrow(
      "has the goal of eval persona",
    );
  });
});
