import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI_EXIT_GATE_FAILED, CLI_EXIT_OK, runCli } from "../cli.js";
import { readBaseline, writeBaseline } from "../report/baseline.js";
import type { BaselineCallerEntry } from "../report/caller-gate.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "../report/testing.js";
import { DEFAULT_PERSONAS_DIR } from "./persona-loader.js";
import { GOOD_CALL_SCRIPTS, recordCallsToDir } from "./testing.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S5. `run --update-baseline` refuses to write a
 * baseline if the present baseline has a graded caller entry and the run has no call or no caller
 * recording for that persona. The callers and the agents are scripted: no key, no network. Each
 * test writes only below a temporary directory.
 */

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

function lines(text: string): string[] {
  return text.split("\n");
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

const A = "changes-order-second-id";
const B = "impatient-arrival-time";
const MANY_CALLS_MS = 60_000;

function refusalLine(ids: readonly string[]): string {
  return `The baseline has a graded caller entry for these personas, but this run has no call or no caller recording for them: ${ids.join(", ")}. The command did not change the baseline and did not write the report.`;
}

let root: string;
let scenarioArgs: string[];
let personasDir: string;
let emptyPersonasDir: string;
let goodDir: string;
let onlyADir: string;
let absentDir: string;
let gradedBaseline: string;
let noCallerBaseline: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "amadeus-evals-cli-run-caller-refresh-"));
  const scenariosDir = await copySeedScenarios(path.join(root, "scenarios"));
  const recordingsDir = path.join(root, "recordings");
  await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
  scenarioArgs = [`--dir=${scenariosDir}`, `--recordings=${recordingsDir}`];

  personasDir = path.join(root, "personas");
  await mkdir(personasDir, { recursive: true });
  for (const id of [A, B]) {
    await copyFile(path.join(DEFAULT_PERSONAS_DIR, `${id}.json`), path.join(personasDir, `${id}.json`));
  }
  emptyPersonasDir = path.join(root, "personas-empty");
  await mkdir(emptyPersonasDir, { recursive: true });

  goodDir = path.join(root, "caller-good");
  await recordCallsToDir({ callerRecordingsDir: goodDir, personasDir, scripts: GOOD_CALL_SCRIPTS });
  onlyADir = path.join(root, "caller-only-a");
  const scriptA = GOOD_CALL_SCRIPTS[A];
  if (scriptA === undefined) {
    throw new Error(`No good call script for ${A}`);
  }
  await recordCallsToDir({ callerRecordingsDir: onlyADir, personasDir, scripts: { [A]: scriptA } });
  absentDir = path.join(root, "caller-absent");

  gradedBaseline = path.join(root, "baseline-graded.json");
  const graded = await run(
    ["run", ...scenarioArgs, `--baseline=${gradedBaseline}`, `--personas=${personasDir}`, `--caller-recordings=${goodDir}`, "--update-baseline"],
    root,
  );
  if (graded.code !== CLI_EXIT_OK) {
    throw new Error(`The update with the good caller recordings failed: ${graded.stdout}\n${graded.stderr}`);
  }
  noCallerBaseline = path.join(root, "baseline-no-caller.json");
  const noCaller = await run(
    ["run", ...scenarioArgs, `--baseline=${noCallerBaseline}`, `--personas=${personasDir}`, `--caller-recordings=${absentDir}`, "--update-baseline"],
    root,
  );
  if (noCaller.code !== CLI_EXIT_OK) {
    throw new Error(`The update with no caller recording failed: ${noCaller.stdout}\n${noCaller.stderr}`);
  }
}, MANY_CALLS_MS);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A copy of a baseline file, so that each test has its own file. */
async function copyOf(file: string, name: string): Promise<string> {
  const target = path.join(root, name);
  await copyFile(file, target);
  return target;
}

describe("run --update-baseline with a graded caller entry and no evidence for it", () => {
  it("the graded baseline has a completed entry for each persona", async () => {
    const baseline = await readBaseline(gradedBaseline);
    expect(baseline?.caller).toEqual([
      { id: A, outcome: "completed" },
      { id: B, outcome: "completed" },
    ]);
    expect(await readFile(noCallerBaseline, "utf8")).not.toContain('"caller"');
  });

  it(
    "(1) no caller recording: exit 3, 1 line with the personas, no baseline change and no report",
    async () => {
      const file = await copyOf(gradedBaseline, "baseline-1.json");
      const before = await readFile(file, "utf8");
      const reportFile = path.join(root, "report-1.md");

      const result = await run(
        [
          "run",
          ...scenarioArgs,
          `--baseline=${file}`,
          `--personas=${personasDir}`,
          `--caller-recordings=${absentDir}`,
          "--update-baseline",
          `--report=${reportFile}`,
        ],
        root,
      );

      expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(lines(result.stderr)).toEqual([refusalLine([A, B])]);
      expect(result.stdout).not.toContain("Wrote the baseline");
      expect(result.stdout).not.toContain("Wrote the report");
      expect(await readFile(file, "utf8")).toBe(before);
      expect(await exists(reportFile)).toBe(false);
    },
    MANY_CALLS_MS,
  );

  it(
    "(2) an empty persona folder (no call): exit 3 and the refusal line",
    async () => {
      const file = await copyOf(gradedBaseline, "baseline-2.json");
      const before = await readFile(file, "utf8");

      const result = await run(
        ["run", ...scenarioArgs, `--baseline=${file}`, `--personas=${emptyPersonasDir}`, `--caller-recordings=${goodDir}`, "--update-baseline"],
        root,
      );

      expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(lines(result.stderr)).toEqual([refusalLine([A, B])]);
      expect(result.stdout).not.toContain("Wrote the baseline");
      expect(await readFile(file, "utf8")).toBe(before);
    },
    MANY_CALLS_MS,
  );

  it(
    "(5) a caller recording for 1 persona only: the refusal line names only the other persona",
    async () => {
      const file = await copyOf(gradedBaseline, "baseline-5.json");
      const before = await readFile(file, "utf8");

      const result = await run(
        ["run", ...scenarioArgs, `--baseline=${file}`, `--personas=${personasDir}`, `--caller-recordings=${onlyADir}`, "--update-baseline"],
        root,
      );

      expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(lines(result.stderr)).toEqual([refusalLine([B])]);
      expect(result.stdout).not.toContain("Wrote the baseline");
      expect(await readFile(file, "utf8")).toBe(before);
    },
    MANY_CALLS_MS,
  );

  it(
    "(6) a caller recording for each graded persona: the update writes the baseline",
    async () => {
      const file = await copyOf(gradedBaseline, "baseline-6.json");

      const result = await run(
        ["run", ...scenarioArgs, `--baseline=${file}`, `--personas=${personasDir}`, `--caller-recordings=${goodDir}`, "--update-baseline"],
        root,
      );

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(lines(result.stdout)).toContain(`Wrote the baseline: ${file}`);
      expect(result.stderr).toBe("");
    },
    MANY_CALLS_MS,
  );

  it(
    "(3) a baseline with no key caller and no caller recording: exit 0, and still no key caller",
    async () => {
      const file = await copyOf(noCallerBaseline, "baseline-3.json");

      const result = await run(
        ["run", ...scenarioArgs, `--baseline=${file}`, `--personas=${personasDir}`, `--caller-recordings=${absentDir}`, "--update-baseline"],
        root,
      );

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(lines(result.stdout)).toContain(`Wrote the baseline: ${file}`);
      expect(result.stderr).toBe("");
      expect(await readFile(file, "utf8")).not.toContain('"caller"');
    },
    MANY_CALLS_MS,
  );

  it(
    "(4) a key caller with only a not_graded entry and no caller recording: exit 0, and the key caller does not change",
    async () => {
      const file = path.join(root, "baseline-4.json");
      const base = await readBaseline(noCallerBaseline);
      expect(base).not.toBeNull();
      const entries: BaselineCallerEntry[] = [{ id: B, outcome: "not_graded", notGraded: "caller_off_script" }];
      await writeBaseline(file, { ...base!, caller: entries });

      const result = await run(
        ["run", ...scenarioArgs, `--baseline=${file}`, `--personas=${personasDir}`, `--caller-recordings=${absentDir}`, "--update-baseline"],
        root,
      );

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(lines(result.stdout)).toContain(`Wrote the baseline: ${file}`);
      expect(result.stderr).toBe("");
      expect((await readBaseline(file))?.caller).toEqual(entries);
    },
    MANY_CALLS_MS,
  );
});
