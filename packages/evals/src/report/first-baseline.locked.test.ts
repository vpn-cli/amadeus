// Locked test of S1 (run 20261225-0458-evalfix): the report section "Comparison with the first baseline".
// The verifier wrote this file from the plan, before the code. Do not change it.
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_EXIT_OK, runCli } from "../cli.js";
import type { ScenarioCheck } from "../scenario.js";
import {
  buildBaseline,
  checkGate,
  DEFAULT_BASELINE_FILE,
  FIRST_BASELINE_FILE_NAME,
  firstBaselineFileFor,
  readBaseline,
} from "./baseline.js";
import { firstBaselineSection, formatReport } from "./format-report.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir, scenarioSummary, suiteOf } from "./testing.js";

// Each command line test does 2 to 4 complete runs of the command line.
vi.setConfig({ testTimeout: 30_000 });

const HEADING = "## Comparison with the first baseline";
const INTRO = [
  HEADING,
  "",
  "The first baseline is the result of the first record run of the conversation set.",
  "Each cell gives the checks that pass, the count of checks and the pass rate.",
];
const NOT_SAME = "The run and the first baseline do not have the same check set.";
const TABLE_HEAD = ["| Scenario | First baseline | This run | Change |", "| --- | ---: | ---: | --- |"];
const FRIDAY: ScenarioCheck = { type: "includes", anyOf: ["Friday"] };

describe("firstBaselineSection (S1)", () => {
  it("(a) gives equal in each row for a run equal to the first baseline, sorted by ID", () => {
    const first = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true], ["includes", false]]]),
      scenarioSummary("beta", [[["no_tool_call", true]]]),
    );
    const run = suiteOf(
      scenarioSummary("beta", [[["no_tool_call", true]]]),
      scenarioSummary("alpha", [[["tool_call", true], ["includes", false]]]),
    );

    expect(firstBaselineSection(run, buildBaseline(first))).toEqual([
      ...INTRO,
      "The run and the first baseline have the same check set: 3 checks in 2 scenarios.",
      "",
      ...TABLE_HEAD,
      "| `alpha` | 1 of 2 (50.0%) | 1 of 2 (50.0%) | equal |",
      "| `beta` | 1 of 1 (100.0%) | 1 of 1 (100.0%) | equal |",
      "| Total | 2 of 3 (66.7%) | 2 of 3 (66.7%) | equal |",
    ]);
  });

  it("(b) gives +1 and -1 for a better and a worse scenario, and the sum in the Total row", () => {
    const first = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true], ["includes", false]]]),
      scenarioSummary("beta", [[["no_tool_call", true]]]),
      scenarioSummary("gamma", [[["max_words", false]]]),
    );
    const run = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true], ["includes", true]]]),
      scenarioSummary("beta", [[["no_tool_call", false]]]),
      scenarioSummary("gamma", [[["max_words", true]]]),
    );

    const lines = firstBaselineSection(run, buildBaseline(first));

    expect(lines.slice(0, 6)).toEqual([
      ...INTRO,
      "The run and the first baseline have the same check set: 4 checks in 3 scenarios.",
      "",
    ]);
    expect(lines.slice(6)).toEqual([
      ...TABLE_HEAD,
      "| `alpha` | 1 of 2 (50.0%) | 2 of 2 (100.0%) | +1 |",
      "| `beta` | 1 of 1 (100.0%) | 0 of 1 (0.0%) | -1 |",
      "| `gamma` | 0 of 1 (0.0%) | 1 of 1 (100.0%) | +1 |",
      "| Total | 2 of 4 (50.0%) | 3 of 4 (75.0%) | +1 |",
    ]);
  });

  it("(c) gives no result for a scenario that did not run, and the count line at the end", () => {
    const first = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true]]]),
      scenarioSummary("beta", [[["includes", true], ["max_words", true]]]),
      scenarioSummary("gamma", [[["no_tool_call", true]]]),
    );
    const run = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true]]]),
      scenarioSummary("beta", [[["includes", false], ["max_words", false]]], "bad_recording", ["Out of date."]),
      scenarioSummary("gamma", [[["no_tool_call", false]]], "not_recorded", ["No recording file."]),
    );

    const lines = firstBaselineSection(run, buildBaseline(first));

    expect(lines.slice(0, 6)).toEqual([
      ...INTRO,
      "The run and the first baseline have the same check set: 4 checks in 3 scenarios.",
      "",
    ]);
    expect(lines.slice(6)).toEqual([
      ...TABLE_HEAD,
      "| `alpha` | 1 of 1 (100.0%) | 1 of 1 (100.0%) | equal |",
      "| `beta` | 2 of 2 (100.0%) | no result (bad recording) | no result |",
      "| `gamma` | 1 of 1 (100.0%) | no result (not recorded) | no result |",
      "| Total | 4 of 4 (100.0%) | 1 of 4 (25.0%) | no result |",
      "",
      "Scenarios with no result in this run: 2. Their checks count as failed in the total of this run.",
    ]);
  });

  it("(d) gives different check set for a changed check and for a check in a different turn", () => {
    const first = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true], ["includes", true]]]),
      scenarioSummary("beta", [[["no_tool_call", true]]]),
      scenarioSummary("gamma", [[["tool_call", true]], [["max_words", true]]]),
    );
    const run = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true], [FRIDAY, true]]]),
      scenarioSummary("beta", [[["no_tool_call", true]]]),
      scenarioSummary("gamma", [[["tool_call", true], ["max_words", true]]]),
    );

    const lines = firstBaselineSection(run, buildBaseline(first));

    expect(lines.slice(0, 6)).toEqual([...INTRO, NOT_SAME, ""]);
    expect(lines.slice(6)).toEqual([
      ...TABLE_HEAD,
      "| `alpha` | 2 of 2 (100.0%) | 2 of 2 (100.0%) | different check set |",
      "| `beta` | 1 of 1 (100.0%) | 1 of 1 (100.0%) | equal |",
      "| `gamma` | 2 of 2 (100.0%) | 2 of 2 (100.0%) | different check set |",
      "| Total | 5 of 5 (100.0%) | 5 of 5 (100.0%) | different check set |",
    ]);
  });

  it("(e) gives absent and no comparison for a scenario on one side only", () => {
    const first = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true]]]),
      scenarioSummary("delta", [[["no_tool_call", false]]]),
    );
    const run = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true]]]),
      scenarioSummary("gamma", [[["includes", true]]]),
    );

    const lines = firstBaselineSection(run, buildBaseline(first));

    expect(lines.slice(0, 6)).toEqual([...INTRO, NOT_SAME, ""]);
    expect(lines.slice(6)).toEqual([
      ...TABLE_HEAD,
      "| `alpha` | 1 of 1 (100.0%) | 1 of 1 (100.0%) | equal |",
      "| `delta` | 0 of 1 (0.0%) | absent | no comparison |",
      "| `gamma` | absent | 1 of 1 (100.0%) | no comparison |",
      "| Total | 1 of 2 (50.0%) | 2 of 2 (100.0%) | different check set |",
    ]);
  });
});

describe("formatReport with a first baseline (S1)", () => {
  const first = buildBaseline(
    suiteOf(scenarioSummary("alpha", [[["tool_call", true], ["includes", false]]]), scenarioSummary("beta", [[["no_tool_call", true]]])),
  );
  const run = suiteOf(
    scenarioSummary("alpha", [[["tool_call", true], ["includes", true]]]),
    scenarioSummary("beta", [[["no_tool_call", true]]]),
  );

  it("(f) has no such section with no fifth argument or with null, and the section is last with a first baseline", () => {
    const gate = checkGate(run, first);
    const plain = formatReport(run, gate);

    expect(plain).not.toContain(HEADING);
    expect(formatReport(run, gate, undefined, undefined, null)).toBe(plain);
    expect(formatReport(run, gate, undefined, undefined, undefined)).toBe(plain);

    const withFirst = formatReport(run, gate, undefined, undefined, first);
    expect(plain.endsWith("\n")).toBe(true);
    expect(withFirst).toBe(`${plain.slice(0, -1)}\n\n${firstBaselineSection(run, first).join("\n")}\n`);
    expect(withFirst.endsWith("| Total | 2 of 3 (66.7%) | 3 of 3 (100.0%) | +1 |\n")).toBe(true);
    expect(withFirst.split("\n").filter((line) => line === HEADING)).toHaveLength(1);
  });
});

describe("the first baseline file (S1)", () => {
  it("(g) is the file baseline-first.json in the directory of the baseline file", () => {
    const dir = path.resolve("some", "dir");

    expect(FIRST_BASELINE_FILE_NAME).toBe("baseline-first.json");
    expect(firstBaselineFileFor(path.join(dir, "baseline.json"))).toBe(path.join(dir, "baseline-first.json"));
    expect(firstBaselineFileFor(path.join(dir, "custom.json"))).toBe(path.join(dir, "baseline-first.json"));
  });

  it("of the package holds the first baseline: 40 scenarios and 211 of 221 checks", async () => {
    const first = await readBaseline(firstBaselineFileFor(DEFAULT_BASELINE_FILE));

    expect(first).not.toBeNull();
    expect(first?.checks).toEqual({ total: 221, passed: 211 });
    expect(first?.scenarios).toHaveLength(40);
  });
});

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCommand(argv: readonly string[], cwd: string): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    cwd,
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

describe("runCli run with a first baseline file (S1)", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let baselineFile: string;
  let firstFile: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-first-baseline-"));
    scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    recordingsDir = path.join(dir, "recordings");
    baselineFile = path.join(dir, "baseline.json");
    firstFile = path.join(dir, FIRST_BASELINE_FILE_NAME);
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const options = (): string[] => ["--dir=scenarios", `--recordings=${recordingsDir}`, `--baseline=${baselineFile}`];

  async function writeBaselineFile(): Promise<void> {
    const update = await runCommand(["run", ...options(), "--update-baseline"], dir);
    expect(update.code).toBe(CLI_EXIT_OK);
  }

  it("(i) writes no such section and prints no message when there is no first baseline file", async () => {
    await writeBaselineFile();

    const result = await runCommand(["run", ...options(), "--report=report.md"], dir);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain("first baseline");
    expect(await readFile(path.join(dir, "report.md"), "utf8")).not.toContain(HEADING);
  });

  it("(h) writes the section with a valid first baseline file beside the baseline file, with the same exit code", async () => {
    await writeBaselineFile();
    const without = await runCommand(["run", ...options(), "--report=without.md"], dir);
    await copyFile(baselineFile, firstFile);

    const result = await runCommand(["run", ...options(), "--report=report.md"], dir);

    expect(result.code).toBe(without.code);
    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stderr).toBe("");
    const report = await readFile(path.join(dir, "report.md"), "utf8");
    expect(report.split("\n").filter((line) => line === HEADING)).toHaveLength(1);
    expect(report).toContain("| `order-status-basic` | 4 of 4 (100.0%) | 4 of 4 (100.0%) | equal |");
    expect(report.endsWith("| Total | 18 of 18 (100.0%) | 18 of 18 (100.0%) | equal |\n")).toBe(true);
    expect(await readFile(path.join(dir, "without.md"), "utf8")).not.toContain(HEADING);

    const update = await runCommand(["run", ...options(), "--update-baseline", "--report=update.md"], dir);
    expect(update.code).toBe(CLI_EXIT_OK);
    expect(await readFile(path.join(dir, "update.md"), "utf8")).toContain(HEADING);
  });

  it("(j) writes the report with no such section and a message when the first baseline file is not valid", async () => {
    await writeBaselineFile();
    const without = await runCommand(["run", ...options(), "--report=without.md"], dir);
    await writeFile(firstFile, "{}", "utf8");

    const result = await runCommand(["run", ...options(), "--report=report.md"], dir);

    expect(result.code).toBe(without.code);
    expect(result.stderr).toContain(`Baseline problems in ${firstFile}`);
    expect(result.stderr.split("\n")).toContain("The report has no comparison with the first baseline.");
    expect(await readFile(path.join(dir, "report.md"), "utf8")).not.toContain(HEADING);
  });
});
