// Locked test of the verifier (run 20261227-0135-promptfix, subtask S2). Do not change it.
// No user turn of an eval scenario is goodbye-only, so the replay of the recordings does not change.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectClosingTurn, isGoodbyeOnly } from "@amadeus/server/src/pipeline/closing-turn.js";
import { describe, expect, it } from "vitest";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const SCENARIO_DIRS = ["scenarios/conversation", "agent-tools/scenarios"];

interface ScenarioFile {
  readonly id: string;
  readonly turns: readonly { readonly user: string }[];
}

function loadScenarioFiles(): ScenarioFile[] {
  const files: ScenarioFile[] = [];
  for (const dir of SCENARIO_DIRS) {
    const full = path.join(PACKAGE_DIR, dir);
    for (const name of readdirSync(full).filter((n) => n.endsWith(".json")).sort()) {
      files.push(JSON.parse(readFileSync(path.join(full, name), "utf8")) as ScenarioFile);
    }
  }
  return files;
}

describe("goodbye-only turns in the eval scenarios", () => {
  const scenarios = loadScenarioFiles();

  it("reads the scenario files of both sets", () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(57);
  });

  it("has no user turn that is goodbye-only", () => {
    const goodbyeOnly = scenarios.flatMap((s) => s.turns.filter((t) => isGoodbyeOnly(t.user)).map((t) => `${s.id}: ${t.user}`));
    expect(goodbyeOnly).toEqual([]);
  });

  it.each(["goodbye-after-order", "goodbye-mentions-order"])("keeps the last turn of %s a closing turn (G28)", (id) => {
    const scenario = scenarios.find((s) => s.id === id);
    expect(scenario).toBeDefined();
    const last = scenario!.turns[scenario!.turns.length - 1]!;
    expect(detectClosingTurn(last.user)).toBe(true);
    expect(isGoodbyeOnly(last.user)).toBe(false);
  });
});
