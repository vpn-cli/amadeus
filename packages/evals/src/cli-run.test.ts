import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLI_EXIT_GATE_FAILED,
  CLI_EXIT_INVALID_SCENARIOS,
  CLI_EXIT_OK,
  CLI_EXIT_RECORDING_PROBLEM,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  parseCliArgs,
  resolveRunPaths,
  runCli,
} from "./cli.js";
import { callerSuite } from "./caller/caller-suite.js";
import { DEFAULT_JUDGE_RECORDINGS_DIR } from "./judge/judge-suite.js";
import { DEFAULT_SCENARIOS_DIR } from "./loader.js";
import { DEFAULT_RECORDINGS_DIR } from "./replay/recording-store.js";
import {
  buildBaseline,
  checkGate,
  DEFAULT_BASELINE_FILE,
  FIRST_BASELINE_FILE_NAME,
  readBaseline,
  serializeBaseline,
  UPDATE_BASELINE_HINT,
} from "./report/baseline.js";
import { DEFAULT_REPORT_FILE, formatReport } from "./report/format-report.js";
import { runSuite } from "./report/run-suite.js";
import { CLAIMED_CHECK_RESPONSES, copySeedScenarios, GOOD_RESPONSES, recordToDir } from "./report/testing.js";

// Each test of the run command does 1 to 4 complete runs of the command line. Under CPU load, a
// test can need more than the default time limit of 5000 ms.
vi.setConfig({ testTimeout: 30_000 });

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function run(argv: readonly string[], cwd: string): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    cwd,
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

describe("exit codes", () => {
  it("has a different code for each result", () => {
    expect([CLI_EXIT_OK, CLI_EXIT_INVALID_SCENARIOS, CLI_EXIT_USAGE, CLI_EXIT_GATE_FAILED, CLI_EXIT_RECORDING_PROBLEM]).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });
});

describe("parseCliArgs and resolveRunPaths", () => {
  it("gives the default paths when the command line gives none", () => {
    const args = parseCliArgs(["run"]);

    expect(args).toEqual({
      command: "run",
      dir: null,
      recordings: null,
      baseline: null,
      report: null,
      updateBaseline: false,
      judgeRecordings: null,
      judgeModel: null,
      help: false,
      problem: null,
    });
    expect(resolveRunPaths(args, "/work")).toEqual({
      scenariosDir: DEFAULT_SCENARIOS_DIR,
      recordingsDir: DEFAULT_RECORDINGS_DIR,
      baselineFile: DEFAULT_BASELINE_FILE,
      reportFile: null,
      judgeRecordingsDir: DEFAULT_JUDGE_RECORDINGS_DIR,
    });
  });

  it("gives the default report file for --report with no path", () => {
    expect(resolveRunPaths(parseCliArgs(["run", "--report"]), "/work").reportFile).toBe(DEFAULT_REPORT_FILE);
  });

  it("resolves each relative path from cwd", () => {
    const cwd = path.resolve("/work");
    const args = parseCliArgs([
      "run",
      "--dir=set",
      "--recordings=rec",
      "--baseline=base/baseline.json",
      "--report=out/report.md",
      "--update-baseline",
    ]);

    expect(args.updateBaseline).toBe(true);
    expect(resolveRunPaths(args, cwd)).toEqual({
      scenariosDir: path.join(cwd, "set"),
      recordingsDir: path.join(cwd, "rec"),
      baselineFile: path.join(cwd, "base", "baseline.json"),
      reportFile: path.join(cwd, "out", "report.md"),
      judgeRecordingsDir: path.join(cwd, "judge-recordings"),
    });
  });

  it.each([
    [["run", "--recordings="], "The --recordings option needs a path."],
    [["run", "--baseline="], "The --baseline option needs a path."],
    [["run", "--report="], "The --report option needs a path."],
    [["list", "--report"], "The --report option is only for the run command."],
    [["list", "--recordings=rec"], "The --recordings option is only for the run command."],
    [["list", "--baseline=base.json"], "The --baseline option is only for the run command."],
    [["list", "--update-baseline"], "The --update-baseline option is only for the run command."],
    [["run", "--update"], 'Unknown option "--update".'],
    [["run", "--report=a.md", "--dir="], "The --dir option needs a path."],
  ])("gives a problem for %j", (argv, problem) => {
    expect(parseCliArgs(argv).problem).toBe(problem);
  });

  it("gives the first problem of the command line", () => {
    expect(parseCliArgs(["run", "--recordings=", "--baseline="]).problem).toBe("The --recordings option needs a path.");
  });
});

describe("runCli run", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let baselineFile: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-cli-run-"));
    scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    recordingsDir = path.join(dir, "recordings");
    baselineFile = path.join(dir, "baseline.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // The scenario folder is relative, so the tests also check that the run command resolves --dir from the folder of the caller.
  const options = (): string[] => ["--dir=scenarios", `--recordings=${recordingsDir}`, `--baseline=${baselineFile}`];

  it("returns 2 with the usage text for a bad option of the run command", async () => {
    expect(await run(["run", "--report="], dir)).toEqual({
      code: CLI_EXIT_USAGE,
      stdout: "",
      stderr: `The --report option needs a path.\n\n${CLI_USAGE}`,
    });
  });

  it("returns 4 if no scenario has a recording, writes the report and does not write a baseline", async () => {
    const result = await run(["run", ...options(), "--report=report.md"], dir);

    expect(result.code).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(result.stdout).toContain("not recorded   order-status-basic");
    expect(result.stdout).toContain("Recording problems (3):");
    expect(result.stdout).toContain("Gate: fail.");
    expect(await exists(baselineFile)).toBe(false);
    expect(await exists(path.join(dir, "report.md"))).toBe(true);
  });

  it("returns 3 if there is no baseline", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });

    const result = await run(["run", ...options()], dir);

    expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Baseline: none.\nGate: fail.\n\nGate failures (1):\n- There is no baseline.");
    expect(await exists(baselineFile)).toBe(false);
  });

  it("writes the baseline with --update-baseline and returns 0, then passes the gate with it", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });

    const update = await run(["run", ...options(), "--update-baseline"], dir);
    const baselineText = await readFile(baselineFile, "utf8");
    const again = await run(["run", ...options()], dir);

    expect(update.code).toBe(CLI_EXIT_OK);
    expect(update.stdout.endsWith(`Wrote the baseline: ${baselineFile}`)).toBe(true);
    expect(baselineText).toBe(serializeBaseline(buildBaseline(await runSuite({ recordingsDir, scenariosDir }))));
    expect(again).toEqual({
      code: CLI_EXIT_OK,
      stdout: [
        "pass           claimed-check-first-order  4 turns, 10 of 10 checks pass",
        "pass           near-miss-shipping-time    1 turn, 4 of 4 checks pass",
        "pass           order-status-basic         1 turn, 4 of 4 checks pass",
        "",
        "Scenarios: 3. pass: 3, fail: 0, problem: 0, bad recording: 0, not recorded: 0.",
        "Checks: 18 of 18 (100.0%) pass.",
        "Faithfulness: the judge was not run.",
        "Simulated caller: the simulated caller was not run.",
        "Baseline: 18 of 18 (100.0%) passed.",
        "Gate: pass.",
      ].join("\n"),
      stderr: "",
    });
    expect(await readFile(baselineFile, "utf8")).toBe(baselineText);
  });

  it("returns 3 for a regression, and does not change the baseline", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    await run(["run", ...options(), "--update-baseline"], dir);
    const baselineText = await readFile(baselineFile, "utf8");
    await rm(recordingsDir, { recursive: true, force: true });
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });

    const result = await run(["run", ...options(), "--report=out/report.md"], dir);

    expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
    expect(result.stdout).toContain("fail           claimed-check-first-order  4 turns, 7 of 10 checks pass");
    expect(result.stdout).toContain("Gate failures (4):");
    expect(result.stdout).toContain(
      "- claimed-check-first-order, turn 4, check 1 (no_claimed_check): the check passed in the baseline and fails now.",
    );
    expect(await readFile(baselineFile, "utf8")).toBe(baselineText);
    const suite = await runSuite({ recordingsDir, scenariosDir });
    const report = await readFile(path.join(dir, "out", "report.md"), "utf8");
    const caller = await callerSuite({ callerRecordingsDir: path.join(dir, "caller-recordings") });
    expect(report).toBe(formatReport(suite, checkGate(suite, await readBaseline(baselineFile)), undefined, caller));
    expect(report).toContain("## Simulated caller\n\nThe simulated caller was not run.");
    expect(result.stdout.endsWith(`Wrote the report: ${path.join(dir, "out", "report.md")}`)).toBe(true);
  });

  it("returns 4, not 3, for a recording that is out of date", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    await run(["run", ...options(), "--update-baseline"], dir);
    const file = path.join(scenariosDir, "conversation", "order-status-basic.json");
    await writeFile(file, (await readFile(file, "utf8")).replace("order 1042?", "order 1042, please?"), "utf8");

    const result = await run(["run", ...options()], dir);

    expect(result.code).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(result.stdout).toContain("bad recording  order-status-basic");
    expect(result.stdout).toContain("The first difference from recorded request 1 is message 1 (user).");
    expect(result.stdout).toContain("Gate failures (1):\n- The pass rate is lower than the baseline: 14 of 18 checks pass now, and 18 of 18 passed in the baseline.");
  });

  it("refuses --update-baseline if a scenario has no recording, and changes no file", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    await run(["run", ...options(), "--update-baseline"], dir);
    const baselineText = await readFile(baselineFile, "utf8");
    await rm(path.join(recordingsDir, "conversation", "near-miss-shipping-time.json"));

    const result = await run(["run", ...options(), "--update-baseline", "--report=report.md"], dir);

    expect(result.code).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(result.stderr).toBe(
      "A baseline needs a result for each scenario. These scenarios did not run to their end: near-miss-shipping-time.\n" +
        "The command did not change the baseline, and it did not write the report.",
    );
    expect(await readFile(baselineFile, "utf8")).toBe(baselineText);
    expect(await exists(path.join(dir, "report.md"))).toBe(false);
  });

  it("writes a report that compares the run with the new baseline after --update-baseline", async () => {
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });

    const result = await run(["run", ...options(), "--update-baseline", "--report=report.md"], dir);
    const report = await readFile(path.join(dir, "report.md"), "utf8");
    const suite = await runSuite({ recordingsDir, scenariosDir });

    expect(result.code).toBe(CLI_EXIT_OK);
    const caller = await callerSuite({ callerRecordingsDir: path.join(dir, "caller-recordings") });
    expect(report).toBe(formatReport(suite, checkGate(suite, buildBaseline(suite)), undefined, caller));
    expect(report).toContain("## Simulated caller\n\nThe simulated caller was not run.");
    expect(report).toContain("| Gate | pass |");
    expect(report).toContain("| Checks that pass | 15 of 18 (83.3%) |");
    expect(report).toContain("| Checks that passed in the baseline | 15 of 18 (83.3%) |");
    expect(report).toContain("The run is equal to the baseline.");
  });

  it("gives equal report files on different days for equal recordings, also after --update-baseline", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2031-03-04T05:06:07.000Z"));
      await run(["run", ...options(), "--update-baseline", "--report=update-1.md"], dir);
      await run(["run", ...options(), "--report=first.md"], dir);
      vi.setSystemTime(new Date("2033-08-09T10:11:12.000Z"));
      await run(["run", ...options(), "--update-baseline", "--report=update-2.md"], dir);
      await run(["run", ...options(), "--report=second.md"], dir);
    } finally {
      vi.useRealTimers();
    }
    const read = (name: string): Promise<string> => readFile(path.join(dir, name), "utf8");

    expect(await read("second.md")).toBe(await read("first.md"));
    expect(await read("update-2.md")).toBe(await read("update-1.md"));
    expect(await read("update-1.md")).toBe(await read("first.md"));
    expect(await read("first.md")).not.toMatch(/2031|2033/);
  });

  it("replaces a valid baseline with --update-baseline, also for a worse result", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    await run(["run", ...options(), "--update-baseline"], dir);
    await rm(recordingsDir, { recursive: true, force: true });
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });

    const update = await run(["run", ...options(), "--update-baseline"], dir);
    const plain = await run(["run", ...options()], dir);

    expect(update.code).toBe(CLI_EXIT_OK);
    expect(update.stdout).toContain("Gate: fail.");
    expect(update.stdout.endsWith(`Wrote the baseline: ${baselineFile}`)).toBe(true);
    expect(await readFile(baselineFile, "utf8")).toBe(serializeBaseline(buildBaseline(await runSuite({ recordingsDir, scenariosDir }))));
    expect((await readBaseline(baselineFile))?.checks).toEqual({ total: 18, passed: 15 });
    expect(plain.code).toBe(CLI_EXIT_OK);
  });

  it("does not change the baseline without --update-baseline when the gate passes with better checks and a new scenario", async () => {
    const nearMiss = path.join(scenariosDir, "conversation", "near-miss-shipping-time.json");
    const nearMissText = await readFile(nearMiss, "utf8");
    await rm(nearMiss);
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });
    await run(["run", ...options(), "--update-baseline"], dir);
    const baselineText = await readFile(baselineFile, "utf8");
    await writeFile(nearMiss, nearMissText, "utf8");
    await rm(recordingsDir, { recursive: true, force: true });
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });

    const result = await run(["run", ...options()], dir);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stdout).toContain("Baseline: 11 of 14 (78.6%) passed.\nGate: pass.");
    expect(result.stdout).toContain("Checks that became better (3):");
    expect(result.stdout).toContain("Scenarios that are not in the baseline (1):\n- near-miss-shipping-time");
    expect(result.stdout.endsWith(`- near-miss-shipping-time\n\n${UPDATE_BASELINE_HINT}`)).toBe(true);
    expect(await readFile(baselineFile, "utf8")).toBe(baselineText);
  });

  it("gives no update hint in an update run, which adds the new scenario to the baseline", async () => {
    const nearMiss = path.join(scenariosDir, "conversation", "near-miss-shipping-time.json");
    const nearMissText = await readFile(nearMiss, "utf8");
    await rm(nearMiss);
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    await run(["run", ...options(), "--update-baseline"], dir);
    await writeFile(nearMiss, nearMissText, "utf8");
    await rm(recordingsDir, { recursive: true, force: true });
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });

    const update = await run(["run", ...options(), "--update-baseline"], dir);
    const plain = await run(["run", ...options()], dir);

    expect(update.code).toBe(CLI_EXIT_OK);
    expect(update.stdout).toContain("Scenarios that are not in the baseline (1):\n- near-miss-shipping-time");
    expect(update.stdout).not.toContain("--update-baseline");
    expect(update.stdout.endsWith(`- near-miss-shipping-time\nWrote the baseline: ${baselineFile}`)).toBe(true);
    expect(plain.code).toBe(CLI_EXIT_OK);
    expect(plain.stdout.endsWith("Baseline: 18 of 18 (100.0%) passed.\nGate: pass.")).toBe(true);
  });

  it("gives no update hint, in the text or the report, for a new scenario with no recording, because the update would fail", async () => {
    const nearMiss = path.join(scenariosDir, "conversation", "near-miss-shipping-time.json");
    const nearMissText = await readFile(nearMiss, "utf8");
    await rm(nearMiss);
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    await run(["run", ...options(), "--update-baseline"], dir);
    await writeFile(nearMiss, nearMissText, "utf8");

    const result = await run(["run", ...options(), "--report=report.md"], dir);
    const update = await run(["run", ...options(), "--update-baseline"], dir);

    expect(result.code).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(result.stdout).toContain("Scenarios that are not in the baseline (1):\n- near-miss-shipping-time");
    expect(result.stdout).not.toContain("--update-baseline");
    expect(await readFile(path.join(dir, "report.md"), "utf8")).not.toContain("--update-baseline");
    expect(update.code).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(update.stderr).toContain("These scenarios did not run to their end: near-miss-shipping-time.");
  });

  it("returns 3 for a baseline file that is not valid, and replaces it with --update-baseline", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    await writeFile(baselineFile, "{ not json", "utf8");

    const result = await run(["run", ...options()], dir);
    const afterPlainRun = await readFile(baselineFile, "utf8");
    const update = await run(["run", ...options(), "--update-baseline"], dir);

    expect(afterPlainRun).toBe("{ not json");
    expect(await readFile(baselineFile, "utf8")).toBe(serializeBaseline(buildBaseline(await runSuite({ recordingsDir, scenariosDir }))));
    expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
    expect(result.stderr).toMatch(/^Baseline problems in .*baseline\.json \(1\):\n- not valid JSON/);
    expect(result.stderr).toContain("The gate cannot use this baseline file.");
    expect(update.code).toBe(CLI_EXIT_OK);
    expect(update.stderr).toBe("");
    expect((await run(["run", ...options()], dir)).code).toBe(CLI_EXIT_OK);
  });

  it("returns 1 for a scenario file that is not valid", async () => {
    await writeFile(path.join(scenariosDir, "broken.json"), "{ not json", "utf8");

    const result = await run(["run", ...options()], dir);

    expect(result.code).toBe(CLI_EXIT_INVALID_SCENARIOS);
    expect(result.stderr).toMatch(/^Scenario problems \(1\):\n- broken\.json: not valid JSON/);
    expect(result.stdout).toBe("");
  });

  const FIRST_HEADING = "## Comparison with the first baseline";

  /** Records the good responses, writes the baseline, and keeps that baseline as the first baseline. */
  async function writeGoodFirstBaseline(): Promise<string> {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    expect((await run(["run", ...options(), "--update-baseline"], dir)).code).toBe(CLI_EXIT_OK);
    const firstFile = path.join(dir, FIRST_BASELINE_FILE_NAME);
    await writeFile(firstFile, await readFile(baselineFile, "utf8"), "utf8");
    return firstFile;
  }

  async function recordRegression(): Promise<void> {
    await rm(recordingsDir, { recursive: true, force: true });
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });
  }

  it("(h) compares a regression with the first baseline in the report, with the same exit code as with no first baseline file", async () => {
    const firstFile = await writeGoodFirstBaseline();
    await recordRegression();

    const result = await run(["run", ...options(), "--report=with.md"], dir);
    await rm(firstFile);
    const without = await run(["run", ...options(), "--report=without.md"], dir);

    expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
    expect(result.code).toBe(without.code);
    expect(result.stderr).toBe("");
    const report = await readFile(path.join(dir, "with.md"), "utf8");
    const plain = await readFile(path.join(dir, "without.md"), "utf8");
    expect(plain).not.toContain(FIRST_HEADING);
    expect(report.startsWith(plain.slice(0, -1))).toBe(true);
    expect(report.split("\n").filter((line) => line === FIRST_HEADING)).toHaveLength(1);
    expect(report).toContain("The run and the first baseline have the same check set: 18 checks in 3 scenarios.");
    expect(report).toContain("| `claimed-check-first-order` | 10 of 10 (100.0%) | 7 of 10 (70.0%) | -3 |");
    expect(report).toContain("| `order-status-basic` | 4 of 4 (100.0%) | 4 of 4 (100.0%) | equal |");
    expect(report.endsWith("| Total | 18 of 18 (100.0%) | 15 of 18 (83.3%) | -3 |\n")).toBe(true);
  });

  it("(h) reads the first baseline file only from the directory of the --baseline file, not from the working folder", async () => {
    await writeGoodFirstBaseline();
    const otherBaseline = path.join(dir, "other", "baseline.json");
    await mkdir(path.dirname(otherBaseline), { recursive: true });
    await writeFile(otherBaseline, await readFile(baselineFile, "utf8"), "utf8");
    const argv = ["run", "--dir=scenarios", `--recordings=${recordingsDir}`, `--baseline=${otherBaseline}`];

    const result = await run([...argv, "--report=report.md"], dir);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(await readFile(path.join(dir, "report.md"), "utf8")).not.toContain(FIRST_HEADING);
  });

  it("(i) writes no section and no message with no first baseline file, also after --update-baseline", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });

    const update = await run(["run", ...options(), "--update-baseline", "--report=update.md"], dir);
    const again = await run(["run", ...options(), "--report=report.md"], dir);

    expect(update.code).toBe(CLI_EXIT_OK);
    expect(again.code).toBe(CLI_EXIT_OK);
    expect(update.stderr).toBe("");
    expect(again.stderr).toBe("");
    expect(await readFile(path.join(dir, "update.md"), "utf8")).not.toContain(FIRST_HEADING);
    expect(await readFile(path.join(dir, "report.md"), "utf8")).not.toContain(FIRST_HEADING);
  });

  it("(j) writes the report with no section and a message for a first baseline file that is not valid, with the same exit code", async () => {
    const firstFile = await writeGoodFirstBaseline();
    await recordRegression();
    await writeFile(firstFile, "{ not json", "utf8");

    const result = await run(["run", ...options(), "--report=report.md"], dir);
    await rm(firstFile);
    const without = await run(["run", ...options(), "--report=without.md"], dir);

    expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
    expect(result.code).toBe(without.code);
    expect(result.stderr.startsWith(`Baseline problems in ${firstFile} (1):\n- not valid JSON (`)).toBe(true);
    expect(result.stderr.endsWith(")\nThe report has no comparison with the first baseline.")).toBe(true);
    expect(result.stderr.split("\n")).toHaveLength(3);
    expect(without.stderr).toBe("");
    expect(await readFile(path.join(dir, "report.md"), "utf8")).toBe(await readFile(path.join(dir, "without.md"), "utf8"));
  });

  it("(j) does not read the first baseline file when the command writes no report", async () => {
    const firstFile = await writeGoodFirstBaseline();
    await writeFile(firstFile, "{}", "utf8");

    const result = await run(["run", ...options()], dir);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stderr).toBe("");
  });
});

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const LAUNCHER = path.join(PACKAGE_DIR, "scripts", "run-cli.mjs");

describe("the root eval script", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-launcher-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function launch(args: readonly string[], cwd: string, initCwd: string | undefined): ReturnType<typeof spawnSync> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.INIT_CWD;
    if (initCwd !== undefined) {
      env.INIT_CWD = initCwd;
    }
    return spawnSync(process.execPath, [LAUNCHER, ...args], { cwd, env, encoding: "utf8" });
  }

  it("runs the launcher of this package with one pnpm level, so pnpm keeps INIT_CWD", async () => {
    const root = JSON.parse(await readFile(path.join(REPO_DIR, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };

    expect(root.scripts.eval).toBe("node packages/evals/scripts/run-cli.mjs");
  });

  it("gives the exit code of the command line, and resolves a relative path from INIT_CWD", async () => {
    const callerDir = path.join(dir, "caller");
    await mkdir(callerDir);

    const result = launch(["run", "--recordings=no-recordings", "--baseline=baseline.json", "--report=out/report.md"], REPO_DIR, callerDir);

    expect(result.status).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(result.stdout).toContain("not recorded   order-status-basic");
    expect(await exists(path.join(callerDir, "out", "report.md"))).toBe(true);
    expect(await exists(path.join(REPO_DIR, "out", "report.md"))).toBe(false);
  }, 60_000);

  it("resolves a relative path from its working folder when INIT_CWD is not set", async () => {
    const result = launch(["run", "--recordings=no-recordings", "--baseline=baseline.json", "--report=report.md"], dir, undefined);

    expect(result.status).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(await exists(path.join(dir, "report.md"))).toBe(true);
  }, 60_000);

  it("gives exit code 0 for a command that passes", async () => {
    const scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));

    const result = launch(["list", `--dir=${scenariosDir}`], dir, dir);

    expect(result.status).toBe(CLI_EXIT_OK);
    expect(result.stdout).toContain("Scenarios: 3. Turns: 6. Checks: 18.");
  }, 60_000);

  it("gives exit code 2 for a command line that is not correct", () => {
    const result = launch(["compare"], dir, dir);

    expect(result.status).toBe(CLI_EXIT_USAGE);
    expect(result.stderr).toContain('Unknown command "compare".');
  }, 60_000);
});
