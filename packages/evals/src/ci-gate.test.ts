import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLI_EXIT_GATE_FAILED, CLI_EXIT_OK, CLI_EXIT_RECORDING_PROBLEM, CLI_EXIT_USAGE, runCli } from "./cli.js";
import { DEFAULT_RECORDINGS_DIR } from "./replay/recording-store.js";
import { DEFAULT_BASELINE_FILE } from "./report/baseline.js";
import { CLAIMED_CHECK_RESPONSES, copySeedScenarios, GOOD_RESPONSES, recordToDir } from "./report/testing.js";
import { AGENT_TOOLS_SET, CONVERSATION_SET, EVAL_SETS } from "./sets.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const GATE_SCRIPT = path.join(PACKAGE_DIR, "scripts", "ci-gate.mjs");
const NOT_RUN = "eval gate: not run";

interface GateRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function startGate(script: string, args: readonly string[]): GateRun {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function notRunText(recordingsDir: string, baselineFile: string): string {
  return `${NOT_RUN}\nNo recording is in ${recordingsDir}, and the baseline ${baselineFile} does not exist.\n`;
}

function stdoutLines(run: GateRun): string[] {
  return run.stdout.split(/\r?\n/);
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

describe("the CI gate script", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let baselineFile: string;
  let options: string[];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-ci-gate-"));
    scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    recordingsDir = path.join(dir, "recordings");
    baselineFile = path.join(dir, "baseline.json");
    options = [`--dir=${scenariosDir}`, `--recordings=${recordingsDir}`, `--baseline=${baselineFile}`];
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function recordGood(): Promise<void> {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
  }

  async function writeBaseline(): Promise<void> {
    const code = await runCli(["run", ...options, "--update-baseline"], {
      stdout: () => undefined,
      stderr: () => undefined,
      cwd: dir,
    });
    expect(code).toBe(CLI_EXIT_OK);
  }

  it("exits 0 and prints the not-run line with no recording and no baseline", () => {
    const run = startGate(GATE_SCRIPT, options);

    expect(run.status).toBe(CLI_EXIT_OK);
    expect(run.stdout).toBe(notRunText(recordingsDir, baselineFile));
    expect(run.stderr).toBe("");
  }, 60_000);

  it("exits 0 and prints the not-run line when the recording folder holds no json file", async () => {
    await mkdir(path.join(recordingsDir, "conversation"), { recursive: true });
    await writeFile(path.join(recordingsDir, "notes.txt"), "No recording.\n", "utf8");

    const run = startGate(GATE_SCRIPT, options);

    expect(run.status).toBe(CLI_EXIT_OK);
    expect(stdoutLines(run)[0]).toBe(NOT_RUN);
  }, 60_000);

  it("exits 0 when each scenario has a recording and the run is equal to the baseline", async () => {
    await recordGood();
    await writeBaseline();

    const run = startGate(GATE_SCRIPT, options);

    expect(run.status).toBe(CLI_EXIT_OK);
    expect(run.stdout).toContain("Gate: pass.");
    expect(run.stdout).not.toContain(NOT_RUN);
  }, 60_000);

  it("exits 3 for a regression", async () => {
    await recordGood();
    await writeBaseline();
    await rm(recordingsDir, { recursive: true, force: true });
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });

    const run = startGate(GATE_SCRIPT, options);

    expect(run.status).toBe(CLI_EXIT_GATE_FAILED);
    expect(run.stdout).toContain("Gate: fail.");
    expect(run.stdout).not.toContain(NOT_RUN);
  }, 60_000);

  it("exits 4 when one scenario has no recording", async () => {
    await recordGood();
    await writeBaseline();
    await unlink(path.join(recordingsDir, "conversation", "near-miss-shipping-time.json"));

    const run = startGate(GATE_SCRIPT, options);

    expect(run.status).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(run.stdout).not.toContain(NOT_RUN);
  }, 60_000);

  it("exits 4 for a baseline with no recording", async () => {
    await recordGood();
    await writeBaseline();
    await rm(recordingsDir, { recursive: true, force: true });

    const run = startGate(GATE_SCRIPT, options);

    expect(run.status).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(run.stdout).not.toContain(NOT_RUN);
  }, 60_000);

  it("exits 3 for recordings with no baseline", async () => {
    await recordGood();

    const run = startGate(GATE_SCRIPT, options);

    expect(run.status).toBe(CLI_EXIT_GATE_FAILED);
    expect(run.stdout).not.toContain(NOT_RUN);
    expect(await exists(baselineFile)).toBe(false);
  }, 60_000);

  it("starts the run command for a path option with an empty value", () => {
    const run = startGate(GATE_SCRIPT, [`--dir=${scenariosDir}`, "--recordings=", `--baseline=${baselineFile}`]);

    expect(run.status).toBe(CLI_EXIT_USAGE);
    expect(run.stdout).not.toContain(NOT_RUN);
  }, 60_000);

  it("uses the folders of its own package when the command line gives no path", async () => {
    const pkg = path.join(await realpath(dir), "pkg");
    const copy = path.join(pkg, "scripts", "ci-gate.mjs");
    await mkdir(path.dirname(copy), { recursive: true });
    await copyFile(GATE_SCRIPT, copy);

    // (a) No recording and no baseline in the folders of the copy.
    const none = startGate(copy, []);
    expect(none.status).toBe(CLI_EXIT_OK);
    expect(stdoutLines(none)[1]).toBe(
      `No recording is in ${path.join(pkg, "recordings")}, and the baseline ${path.join(pkg, "baseline.json")} does not exist.`,
    );

    // (b) A baseline file and no recording: the copy starts the run command. It cannot start in the copy, so the code is not 0.
    await writeFile(path.join(pkg, "baseline.json"), "{}\n", "utf8");
    const baselineOnly = startGate(copy, []);
    expect(baselineOnly.status).not.toBe(CLI_EXIT_OK);
    expect(baselineOnly.stdout).not.toContain(NOT_RUN);

    // (c) A recording and no baseline: the same result.
    await rm(path.join(pkg, "baseline.json"));
    await mkdir(path.join(pkg, "recordings", "conversation"), { recursive: true });
    await writeFile(path.join(pkg, "recordings", "conversation", "a.json"), "{}\n", "utf8");
    const recordingOnly = startGate(copy, []);
    expect(recordingOnly.status).not.toBe(CLI_EXIT_OK);
    expect(recordingOnly.stdout).not.toContain(NOT_RUN);

    // The default paths of the script are the default paths of the run command.
    expect(path.relative(PACKAGE_DIR, DEFAULT_RECORDINGS_DIR)).toBe("recordings");
    expect(path.relative(PACKAGE_DIR, DEFAULT_BASELINE_FILE)).toBe("baseline.json");
  }, 60_000);
});

describe("the CI gate script with the eval sets", () => {
  const AGENT_TOOLS_NOT_RUN = "eval gate (agent-tools): not run";
  let dir: string;
  let pkg: string;
  let copy: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "amadeus-evals-ci-gate-sets-")));
    pkg = path.join(dir, "pkg");
    copy = path.join(pkg, "scripts", "ci-gate.mjs");
    await mkdir(path.dirname(copy), { recursive: true });
    await copyFile(GATE_SCRIPT, copy);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** The path of a set in the folder of the copy: the same path relative to the package folder. */
  function inCopy(file: string): string {
    return path.join(pkg, path.relative(PACKAGE_DIR, file));
  }

  it("examines each set of EVAL_SETS with the paths of the set, and exits 0 with no recording and no baseline", () => {
    const run = startGate(copy, []);

    expect(run.status).toBe(CLI_EXIT_OK);
    expect(run.stderr).toBe("");
    // The table of the script has the sets of EVAL_SETS, in the same sequence and with the same paths.
    const label = (name: string): string => (name === CONVERSATION_SET.name ? NOT_RUN : `eval gate (${name}): not run`);
    expect(run.stdout).toBe(
      EVAL_SETS.map(
        (set) =>
          `${label(set.name)}\nNo recording is in ${inCopy(set.recordingsDir)}, and the baseline ${inCopy(set.baselineFile)} does not exist.\n`,
      ).join(""),
    );
    expect(stdoutLines(run)[2]).toBe(AGENT_TOOLS_NOT_RUN);
    expect(stdoutLines(run)[0]).toBe(NOT_RUN);
  }, 60_000);

  it("examines the agent-tools set after a failed conversation gate, and gives the first exit code that is not 0", async () => {
    await writeFile(path.join(pkg, "baseline.json"), "{}\n", "utf8");

    const run = startGate(copy, []);

    expect(run.status).not.toBe(CLI_EXIT_OK);
    expect(run.stdout).not.toContain(NOT_RUN);
    expect(stdoutLines(run).filter((line) => line !== "")).toEqual([
      AGENT_TOOLS_NOT_RUN,
      `No recording is in ${inCopy(AGENT_TOOLS_SET.recordingsDir)}, and the baseline ${inCopy(AGENT_TOOLS_SET.baselineFile)} does not exist.`,
    ]);
  }, 60_000);

  it("starts the run command of agent-tools for a baseline of the set, and keeps the not-run line of conversation", async () => {
    await mkdir(path.join(pkg, "agent-tools"), { recursive: true });
    await writeFile(path.join(pkg, "agent-tools", "baseline.json"), "{}\n", "utf8");

    const run = startGate(copy, []);

    expect(run.status).not.toBe(CLI_EXIT_OK);
    expect(stdoutLines(run)[0]).toBe(NOT_RUN);
    expect(run.stdout).not.toContain(AGENT_TOOLS_NOT_RUN);
  }, 60_000);

  it("examines one gate with --set=agent-tools and path options", () => {
    const recordingsDir = path.join(dir, "recordings");
    const baselineFile = path.join(dir, "baseline.json");

    const run = startGate(GATE_SCRIPT, [
      "--set=agent-tools",
      `--dir=${AGENT_TOOLS_SET.scenariosDir}`,
      `--recordings=${recordingsDir}`,
      `--baseline=${baselineFile}`,
    ]);

    expect(run.status).toBe(CLI_EXIT_OK);
    expect(run.stdout).toBe(
      `${AGENT_TOOLS_NOT_RUN}\nNo recording is in ${recordingsDir}, and the baseline ${baselineFile} does not exist.\n`,
    );
  }, 60_000);

  it("starts the run command for an unknown set name, which gives exit code 2", () => {
    const run = startGate(GATE_SCRIPT, ["--set=nope"]);

    expect(run.status).toBe(CLI_EXIT_USAGE);
    expect(run.stdout).not.toContain("not run");
  }, 60_000);
});
