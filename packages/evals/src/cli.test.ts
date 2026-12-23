import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLI_USAGE, formatScenarioList, runCli } from "./cli.js";
import type { LoadedScenario } from "./loader.js";

function scenarioJson(id: string, tags: readonly string[], turnCount: number): string {
  return JSON.stringify({
    version: 1,
    id,
    title: `Scenario ${id}`,
    tags,
    turns: Array.from({ length: turnCount }, () => ({
      user: "Hello",
      checks: [{ type: "no_tool_call" }, { type: "no_markdown" }],
    })),
  });
}

interface CliRun {
  readonly code: number;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

async function run(argv: readonly string[], cwd: string): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    cwd,
  });
  return { code, stdout, stderr };
}

describe("formatScenarioList", () => {
  it("prints aligned columns and the totals", () => {
    const loaded: LoadedScenario[] = [
      {
        file: "conversation/a-one.json",
        scenario: {
          version: 1,
          id: "a-one",
          title: "A",
          tags: ["tool", "memory"],
          turns: [
            { user: "Hello", checks: [{ type: "no_tool_call" }] },
            { user: "Bye", checks: [] },
          ],
        },
      },
      {
        file: "speech/long-scenario-id.json",
        scenario: {
          version: 1,
          id: "long-scenario-id",
          title: "B",
          tags: ["speech"],
          turns: [{ user: "Hello", checks: [{ type: "no_markdown" }, { type: "max_words", value: 5 }] }],
        },
      },
    ];

    expect(formatScenarioList(loaded)).toBe(
      [
        "ID                TURNS  CHECKS  TAGS         FILE",
        "a-one             2      1       tool,memory  conversation/a-one.json",
        "long-scenario-id  1      2       speech       speech/long-scenario-id.json",
        "",
        "Scenarios: 2. Turns: 3. Checks: 3.",
      ].join("\n"),
    );
  });

  it("prints the header and zero totals for an empty list", () => {
    expect(formatScenarioList([])).toBe("ID  TURNS  CHECKS  TAGS  FILE\n\nScenarios: 0. Turns: 0. Checks: 0.");
  });
});

describe("runCli", () => {
  let dir: string;

  async function put(file: string, text: string): Promise<void> {
    const target = path.join(dir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-cli-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("list prints the scenarios of --dir and returns 0", async () => {
    await put("set/a-one.json", scenarioJson("a-one", ["tool"], 2));
    await put("set/b-two.json", scenarioJson("b-two", ["near-miss"], 1));

    const result = await run(["list", `--dir=${path.join(dir, "set")}`], dir);

    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(result.stdout).toEqual([
      [
        "ID     TURNS  CHECKS  TAGS       FILE",
        "a-one  2      4       tool       a-one.json",
        "b-two  1      2       near-miss  b-two.json",
        "",
        "Scenarios: 2. Turns: 3. Checks: 6.",
      ].join("\n"),
    ]);
  });

  it("list resolves a relative --dir from cwd, and ignores a -- separator", async () => {
    await put("set/a-one.json", scenarioJson("a-one", ["tool"], 1));

    const result = await run(["--", "list", "--dir=set"], dir);

    expect(result.code).toBe(0);
    expect(result.stdout[0]).toContain("a-one.json");
  });

  it("list uses the scenarios of this package when --dir is absent", async () => {
    const result = await run(["list"], dir);

    expect(result.code).toBe(0);
    expect(result.stdout[0]).toContain("conversation/order-status-basic.json");
  });

  it("list returns 1 and prints each problem when a file is not valid", async () => {
    await put("a-one.json", "{ not json");
    await put("b-two.json", scenarioJson("b-two", ["tool"], 1));

    const result = await run(["list", `--dir=${dir}`], dir);

    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(/^Scenario problems \(1\):\n- a-one\.json: not valid JSON/);
  });

  it("returns 2 with the usage text for no command, an unknown command and a bad option", async () => {
    expect(await run([], dir)).toEqual({ code: 2, stdout: [], stderr: [CLI_USAGE] });
    expect(await run(["compare"], dir)).toEqual({
      code: 2,
      stdout: [],
      stderr: [`Unknown command "compare".\n\n${CLI_USAGE}`],
    });
    expect(await run(["list", "--tag=tool"], dir)).toEqual({
      code: 2,
      stdout: [],
      stderr: [`Unknown option "--tag=tool".\n\n${CLI_USAGE}`],
    });
    expect(await run(["list", "--dir="], dir)).toEqual({
      code: 2,
      stdout: [],
      stderr: [`The --dir option needs a path.\n\n${CLI_USAGE}`],
    });
    expect(await run(["list", "extra"], dir)).toEqual({
      code: 2,
      stdout: [],
      stderr: [`Unexpected argument "extra".\n\n${CLI_USAGE}`],
    });
  });

  it("--help prints the usage text and returns 0", async () => {
    expect(await run(["--help"], dir)).toEqual({ code: 0, stdout: [CLI_USAGE], stderr: [] });
  });
});
