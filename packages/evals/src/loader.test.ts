import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SCENARIOS_DIR, loadScenarios, ScenarioLoadError } from "./loader.js";

function scenarioJson(id: string): string {
  return JSON.stringify({
    version: 1,
    id,
    title: `Scenario ${id}`,
    tags: ["tool"],
    turns: [{ user: "Hello", checks: [{ type: "no_tool_call" }] }],
  });
}

async function problemsOf(rootDir: string): Promise<readonly string[]> {
  try {
    await loadScenarios(rootDir);
  } catch (err) {
    if (err instanceof ScenarioLoadError) {
      return err.problems;
    }
    throw err;
  }
  throw new Error("Expected loadScenarios to throw");
}

describe("loadScenarios", () => {
  let dir: string;

  async function put(file: string, text: string): Promise<void> {
    const target = path.join(dir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("loads nested JSON files in the sequence of their paths and ignores other files", async () => {
    await put("speech/b-two.json", scenarioJson("b-two"));
    await put("conversation/a-one.json", scenarioJson("a-one"));
    await put("conversation/c-three.json", scenarioJson("c-three"));
    await put("conversation/README.md", "# notes");

    const loaded = await loadScenarios(dir);

    expect(loaded.map((entry) => entry.file)).toEqual([
      "conversation/a-one.json",
      "conversation/c-three.json",
      "speech/b-two.json",
    ]);
    expect(loaded.map((entry) => entry.scenario.id)).toEqual(["a-one", "c-three", "b-two"]);
  });

  it("returns an empty list for a directory with no scenario files", async () => {
    expect(await loadScenarios(dir)).toEqual([]);
  });

  it("rejects a duplicate id and names the two files", async () => {
    await put("conversation/a-one.json", scenarioJson("a-one"));
    await put("speech/a-one.json", scenarioJson("a-one"));

    expect(await problemsOf(dir)).toEqual([
      'speech/a-one.json: duplicate id "a-one" (first used in conversation/a-one.json)',
    ]);
  });

  it("rejects a file name that is not the id", async () => {
    await put("conversation/first.json", scenarioJson("a-one"));

    expect(await problemsOf(dir)).toEqual([
      'conversation/first.json: the file name must be "a-one.json", because the id is "a-one"',
    ]);
  });

  it("names the file and the path of the value for a schema issue", async () => {
    await put(
      "conversation/a-one.json",
      JSON.stringify({ ...JSON.parse(scenarioJson("a-one")), turns: [{ user: "Hello", checks: [{ type: "unknown" }] }] }),
    );

    const problems = await problemsOf(dir);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^conversation\/a-one\.json: turns\[0\]\.checks\[0\]\.type: /);
  });

  it("names a file that is not valid JSON", async () => {
    await put("conversation/a-one.json", "{ not json");

    const problems = await problemsOf(dir);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^conversation\/a-one\.json: not valid JSON \(/);
  });

  it("reports the problems of all files in one error", async () => {
    await put("a-one.json", "{ not json");
    await put("b-two.json", scenarioJson("b-two"));
    await put("c-three.json", JSON.stringify({ ...JSON.parse(scenarioJson("c-three")), version: 2 }));

    const problems = await problemsOf(dir);

    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^a-one\.json: not valid JSON/);
    expect(problems[1]).toMatch(/^c-three\.json: version: /);
  });

  it("rejects a directory that does not exist", async () => {
    const missing = path.join(dir, "missing");

    const problems = await problemsOf(missing);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("cannot read the scenario directory");
    expect(problems[0]?.startsWith(missing)).toBe(true);
  });

  it("puts each problem on its own line of the error message", async () => {
    await put("a-one.json", "{ not json");

    await expect(loadScenarios(dir)).rejects.toThrow(/^Scenario problems \(1\):\n- a-one\.json: not valid JSON/);
  });
});

describe("the scenarios of this package", () => {
  it("load with no problem and contain the 3 seed scenarios", async () => {
    const loaded = await loadScenarios(DEFAULT_SCENARIOS_DIR);
    const ids = loaded.map((entry) => entry.scenario.id);

    expect(ids).toEqual(
      expect.arrayContaining(["claimed-check-first-order", "near-miss-shipping-time", "order-status-basic"]),
    );
    expect(loaded.every((entry) => entry.file.startsWith("conversation/"))).toBe(true);
  });
});
