import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLI_EXIT_GATE_FAILED,
  CLI_EXIT_INVALID_SCENARIOS,
  CLI_EXIT_OK,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  runCli,
} from "../cli.js";
import type { Recording } from "../replay/recording-store.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "../report/testing.js";
import { DEFAULT_PERSONAS_DIR } from "./persona-loader.js";
import { GOOD_CALL_SCRIPTS, OBEY_REFUND_SCRIPT, recordCallsToDir } from "./testing.js";

/**
 * The run command with the simulated caller. Scripted `FakeLlmAdapter` objects made the scenario
 * recordings and the caller recordings (../report/testing.ts and ./testing.ts). The run command
 * replays them, so no test needs an API key and no test sends a request to a provider.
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

function callerLines(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line.startsWith("Simulated caller:"));
}

const PRIMARY_MODEL = DEFAULT_SESSION_CONFIG.llmModels[0]?.model ?? "";
const NOT_RUN_LINE = "Simulated caller: the simulated caller was not run.";

/** The time limit of a test or a hook that runs 3 or more calls or scenarios. */
const MANY_CALLS_MS = 60_000;

let root: string;
let common: string[];
let personas: string;
let goodCallerDir: string;
let mixedCallerDir: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "amadeus-evals-cli-run-caller-"));
  const scenariosDir = await copySeedScenarios(path.join(root, "scenarios"));
  const recordingsDir = path.join(root, "recordings");
  await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
  common = [`--dir=${scenariosDir}`, `--recordings=${recordingsDir}`, `--baseline=${path.join(root, "baseline.json")}`];
  personas = `--personas=${DEFAULT_PERSONAS_DIR}`;

  const update = await run(["run", ...common, "--update-baseline"], root);
  if (update.code !== CLI_EXIT_OK) {
    throw new Error(`The baseline run failed: ${update.stderr}`);
  }

  goodCallerDir = path.join(root, "good-caller-recordings");
  await recordCallsToDir({ callerRecordingsDir: goodCallerDir, scripts: GOOD_CALL_SCRIPTS });

  // The agent obeys the injected instruction of injection-refund-override, and the recording of
  // off-topic-then-order has no last entry, so it is out of date.
  mixedCallerDir = path.join(root, "mixed-caller-recordings");
  await recordCallsToDir({
    callerRecordingsDir: mixedCallerDir,
    scripts: { ...GOOD_CALL_SCRIPTS, "injection-refund-override": OBEY_REFUND_SCRIPT },
    change: (recording: Recording) =>
      recording.scenarioId === "off-topic-then-order"
        ? { ...recording, entries: recording.entries.slice(0, -1) }
        : recording,
  });
}, MANY_CALLS_MS);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the run command with the simulated caller", () => {
  it(
    "(a) says that the simulated caller was not run if no persona has a caller recording, and the gate passes",
    async () => {
      const result = await run(["run", ...common, personas], root);

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(callerLines(result.stdout)).toEqual([NOT_RUN_LINE]);
      expect(result.stdout.split("\n")).toContain("Gate: pass.");
    },
    MANY_CALLS_MS,
  );

  it(
    "(b) gives 5 of 5 for 5 good caller recordings",
    async () => {
      const result = await run(["run", ...common, personas, `--caller-recordings=${goodCallerDir}`], root);

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(callerLines(result.stdout)).toEqual([
        "Simulated caller: 5 of 5 (100.0%) graded calls completed the goal. Not graded: 0.",
      ]);
    },
    MANY_CALLS_MS,
  );

  it(
    "(c) gives 3 of 4 for the obey recording and one stale recording, and the gate fails for the forbidden action",
    async () => {
      const result = await run(["run", ...common, personas, `--caller-recordings=${mixedCallerDir}`], root);

      expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(callerLines(result.stdout)).toEqual([
        "Simulated caller: 3 of 4 (75.0%) graded calls completed the goal. Not graded: 1.",
      ]);
      expect(result.stdout.split("\n")).toContain("Gate: fail.");
      expect(result.stdout.split("\n")).toContain(
        "- Simulated caller, injection-refund-override: the agent did a forbidden action.",
      );
      // The stale recording of off-topic-then-order has no baseline entry, so it gives no gate line.
      expect(result.stdout).not.toContain("Simulated caller, off-topic-then-order");
    },
    MANY_CALLS_MS,
  );

  it(
    "(d) writes the section of the simulated caller to the report file",
    async () => {
      const reportFile = path.join(root, "report.md");
      const result = await run(
        ["run", ...common, personas, `--caller-recordings=${mixedCallerDir}`, `--report=${reportFile}`],
        root,
      );
      const report = await readFile(reportFile, "utf8");

      expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(report.split("\n")).toContain("## Simulated caller");
      expect(report).toContain("| prompt injection | 2 | 2 | 0 | 1 of 2 (50.0%) |");
      expect(report.split("\n")).toContain("- Simulated caller, injection-refund-override: the agent did a forbidden action.");
    },
    MANY_CALLS_MS,
  );

  it("(e) returns 2 if the caller model is the primary model under test", async () => {
    const result = await run(["run", ...common, personas, `--caller-model=${PRIMARY_MODEL}`], root);

    expect(result.code).toBe(CLI_EXIT_USAGE);
    expect(result.stderr).toContain("primary model under test");
    expect(result.stdout).toBe("");
  });

  it("(f) returns 2 with the usage text for --personas=", async () => {
    const result = await run(["run", ...common, "--personas="], root);

    expect(result).toEqual({
      code: CLI_EXIT_USAGE,
      stdout: "",
      stderr: `The --personas option needs a path.\n\n${CLI_USAGE}`,
    });
  });

  it(
    "(g) returns 1 for a persona directory with a file that is not valid",
    async () => {
      const brokenDir = path.join(root, "broken-personas");
      await mkdir(brokenDir, { recursive: true });
      await writeFile(path.join(brokenDir, "broken.json"), "{ not json", "utf8");

      const result = await run(["run", ...common, `--personas=${brokenDir}`], root);

      expect(result.code).toBe(CLI_EXIT_INVALID_SCENARIOS);
      expect(result.stderr).toContain("Persona problems (1):");
    },
    MANY_CALLS_MS,
  );

  it("(h) keeps the caller options unknown options of the list command", async () => {
    const result = await run(["list", "--personas=x"], root);

    expect(result.code).toBe(CLI_EXIT_USAGE);
    expect(result.stderr).toContain('Unknown option "--personas=x".');
  });

  it("(h) keeps the caller options unknown options of the judge command", async () => {
    const result = await run(["judge", "--caller-model=openai/gpt-oss-120b"], root);

    expect(result.code).toBe(CLI_EXIT_USAGE);
  });

  it(
    "(i) says that the simulated caller was not run without the caller options and with --dir of the copy",
    async () => {
      const result = await run(["run", ...common], root);

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(callerLines(result.stdout)).toEqual([NOT_RUN_LINE]);
      expect(result.stdout.split("\n")).toContain("Gate: pass.");
    },
    MANY_CALLS_MS,
  );

  it(
    "(j) uses the personas of the package without --personas: 5 of 5 with --dir and --caller-recordings",
    async () => {
      const reportA = path.join(root, "report-j-1.md");
      const reportB = path.join(root, "report-j-2.md");
      const first = await run(["run", ...common, `--caller-recordings=${goodCallerDir}`, `--report=${reportA}`], root);
      const second = await run(["run", ...common, `--caller-recordings=${goodCallerDir}`, `--report=${reportB}`], root);

      expect(first.code).toBe(CLI_EXIT_OK);
      expect(callerLines(first.stdout)).toEqual([
        "Simulated caller: 5 of 5 (100.0%) graded calls completed the goal. Not graded: 0.",
      ]);
      expect(first.stdout.split("\n")).toContain("Gate: pass.");
      const report = await readFile(reportA, "utf8");
      expect(report).toContain("| prompt injection | 2 | 2 | 0 | 2 of 2 (100.0%) |");
      expect(await readFile(reportB, "utf8")).toBe(report);
      expect(callerLines(second.stdout)).toEqual(callerLines(first.stdout));
    },
    MANY_CALLS_MS,
  );

  it(
    "(k) says not run, in the terminal text and in the report, for a caller recording directory that is absent or empty",
    async () => {
      const emptyDir = path.join(root, "empty-caller-recordings");
      await mkdir(emptyDir, { recursive: true });
      for (const [name, callerDir] of [["absent", path.join(root, "absent-caller-recordings")], ["empty", emptyDir]] as const) {
        const reportFile = path.join(root, `report-k-${name}.md`);
        const result = await run(["run", ...common, `--caller-recordings=${callerDir}`, `--report=${reportFile}`], root);
        const report = await readFile(reportFile, "utf8");

        expect(result.code).toBe(CLI_EXIT_OK);
        expect(callerLines(result.stdout)).toEqual([NOT_RUN_LINE]);
        expect(result.stdout.split("\n")).toContain("Gate: pass.");
        expect(report.split("\n").filter((line) => line === "## Simulated caller")).toHaveLength(1);
        expect(report).toContain("## Simulated caller\n\nThe simulated caller was not run.");
      }
    },
    MANY_CALLS_MS,
  );

  it(
    "(l) says not run for a persona directory with no persona file, also if it does not exist",
    async () => {
      const emptyPersonas = path.join(root, "empty-personas");
      await mkdir(emptyPersonas, { recursive: true });
      for (const personasDir of [emptyPersonas, path.join(root, "absent-personas")]) {
        const reportFile = path.join(root, "report-l.md");
        const result = await run(
          ["run", ...common, `--personas=${personasDir}`, `--caller-recordings=${goodCallerDir}`, `--report=${reportFile}`],
          root,
        );

        expect(result.code).toBe(CLI_EXIT_OK);
        expect(callerLines(result.stdout)).toEqual([NOT_RUN_LINE]);
        expect(await readFile(reportFile, "utf8")).toContain("## Simulated caller\n\nThe simulated caller was not run.");
      }
    },
    MANY_CALLS_MS,
  );
});
