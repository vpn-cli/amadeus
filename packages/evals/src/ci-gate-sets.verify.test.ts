import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLI_EXIT_OK } from "./cli.js";
import { copySeedScenarios } from "./report/testing.js";
import { AGENT_TOOLS_SET, CONVERSATION_SET } from "./sets.js";

// Locked test of the verifier (run 20261226-0625-toolevals, subtask S5). Do not change it.
// The CI gate script examines the gate of each set when it gets no path option. The tests start a
// copy of the script in a temp folder, or the script with path options in a temp folder. No test
// reads a key, and no test writes a file in the repo.

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const GATE_SCRIPT = path.join(PACKAGE_DIR, "scripts", "ci-gate.mjs");
const NOT_RUN = "eval gate: not run";
const AGENT_TOOLS_NOT_RUN = "eval gate (agent-tools): not run";

interface GateRun {
  readonly status: number | null;
  readonly stdout: string;
}

function startGate(script: string, args: readonly string[]): GateRun {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout };
}

function pathLine(recordingsDir: string, baselineFile: string): string {
  return `No recording is in ${recordingsDir}, and the baseline ${baselineFile} does not exist.`;
}

describe("the CI gate script with 2 sets (locked)", () => {
  let dir: string;
  let pkg: string;
  let copy: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "amadeus-ci-gate-sets-verify-")));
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

  it("prints a not-run line and a path line for each set, and exits 0, with no recording and no baseline", () => {
    const run = startGate(copy, []);

    expect(run.status).toBe(CLI_EXIT_OK);
    expect(run.stdout).toBe(
      [
        NOT_RUN,
        pathLine(inCopy(CONVERSATION_SET.recordingsDir), inCopy(CONVERSATION_SET.baselineFile)),
        AGENT_TOOLS_NOT_RUN,
        pathLine(inCopy(AGENT_TOOLS_SET.recordingsDir), inCopy(AGENT_TOOLS_SET.baselineFile)),
        "",
      ].join("\n"),
    );
    expect(inCopy(AGENT_TOOLS_SET.recordingsDir)).toBe(path.join(pkg, "agent-tools", "recordings"));
    expect(inCopy(AGENT_TOOLS_SET.baselineFile)).toBe(path.join(pkg, "agent-tools", "baseline.json"));
  }, 60_000);

  it("starts the run of agent-tools for its baseline, and still prints the not-run line of conversation", async () => {
    await mkdir(path.join(pkg, "agent-tools"), { recursive: true });
    await writeFile(path.join(pkg, "agent-tools", "baseline.json"), "{}\n", "utf8");

    const run = startGate(copy, []);

    expect(run.status).not.toBe(CLI_EXIT_OK);
    expect(run.stdout).toContain(NOT_RUN);
    expect(run.stdout).not.toContain(AGENT_TOOLS_NOT_RUN);
  }, 60_000);

  it("starts the run of agent-tools for a recording of the set", async () => {
    await mkdir(path.join(pkg, "agent-tools", "recordings", "x"), { recursive: true });
    await writeFile(path.join(pkg, "agent-tools", "recordings", "x", "a.json"), "{}\n", "utf8");

    const run = startGate(copy, []);

    expect(run.status).not.toBe(CLI_EXIT_OK);
    expect(run.stdout).not.toContain(AGENT_TOOLS_NOT_RUN);
  }, 60_000);

  it("examines each set: a failed conversation gate does not stop the agent-tools gate", async () => {
    await writeFile(path.join(pkg, "baseline.json"), "{}\n", "utf8");

    const run = startGate(copy, []);

    expect(run.status).not.toBe(CLI_EXIT_OK);
    expect(run.stdout).toContain(AGENT_TOOLS_NOT_RUN);
    expect(run.stdout).not.toContain(NOT_RUN);
  }, 60_000);

  it("examines one gate with the option --set and path options", async () => {
    const scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    const recordingsDir = path.join(dir, "recordings");
    const baselineFile = path.join(dir, "baseline.json");

    const run = startGate(GATE_SCRIPT, [
      "--set=agent-tools",
      `--dir=${scenariosDir}`,
      `--recordings=${recordingsDir}`,
      `--baseline=${baselineFile}`,
    ]);

    expect(run.status).toBe(CLI_EXIT_OK);
    expect(run.stdout).toBe(`${AGENT_TOOLS_NOT_RUN}\n${pathLine(recordingsDir, baselineFile)}\n`);
  }, 60_000);
});
