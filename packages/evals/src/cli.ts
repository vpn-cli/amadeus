import path from "node:path";
import { DEFAULT_SCENARIOS_DIR, loadScenarios, ScenarioLoadError, type LoadedScenario } from "./loader.js";
import { DEFAULT_RECORDINGS_DIR } from "./replay/recording-store.js";
import {
  type Baseline,
  BaselineBuildError,
  BaselineFileError,
  buildBaseline,
  checkGate,
  DEFAULT_BASELINE_FILE,
  readBaseline,
  updateBaselineHint,
  writeBaseline,
} from "./report/baseline.js";
import { DEFAULT_REPORT_FILE, formatReport, formatRunText, writeReport } from "./report/format-report.js";
import { runSuite, type SuiteSummary } from "./report/run-suite.js";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The directory that a relative path option starts from. */
  readonly cwd: string;
}

export const CLI_EXIT_OK = 0;
/** One or more scenario files are not valid. */
export const CLI_EXIT_INVALID_SCENARIOS = 1;
/** The command line is not correct. */
export const CLI_EXIT_USAGE = 2;
/** The gate failed: a regression, a session problem, a baseline that is absent or not valid. */
export const CLI_EXIT_GATE_FAILED = 3;
/** A recording is absent, not valid or out of date. This code has priority over `CLI_EXIT_GATE_FAILED`. */
export const CLI_EXIT_RECORDING_PROBLEM = 4;

export const CLI_USAGE = [
  "Usage: pnpm eval <command> [options]",
  "",
  "Commands:",
  "  list                 Validate all scenario files and print one line for each scenario.",
  "  run                  Run all scenarios with the recorded LLM responses, and compare the",
  "                       result with the baseline. The run needs no API key.",
  "",
  "Options:",
  "  --dir=<path>         The scenario directory (default: packages/evals/scenarios).",
  "  --help               Print this text.",
  "",
  "Options of the run command:",
  "  --recordings=<path>  The recording directory (default: packages/evals/recordings).",
  "  --baseline=<path>    The baseline file (default: packages/evals/baseline.json).",
  "  --report[=<path>]    Write the Markdown report (default path: docs/eval-report.md).",
  "  --update-baseline    Write the result of this run as the new baseline. Without this",
  "                       option, the command never changes the baseline.",
  "",
  "Exit codes:",
  "  0  The command passed. For run: the run agrees with the baseline.",
  "  1  One or more scenario files are not valid.",
  "  2  The command line is not correct.",
  "  3  The gate failed: a regression, a session problem, or no valid baseline.",
  "  4  A recording is absent, not valid or out of date. Record the scenario again.",
].join("\n");

/** A text table with one line for each scenario, and a line of totals. */
export function formatScenarioList(loaded: readonly LoadedScenario[]): string {
  const rows = [
    ["ID", "TURNS", "CHECKS", "TAGS", "FILE"],
    ...loaded.map(({ file, scenario }) => [
      scenario.id,
      String(scenario.turns.length),
      String(scenario.turns.reduce((sum, turn) => sum + turn.checks.length, 0)),
      scenario.tags.join(","),
      file,
    ]),
  ];
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0))) ?? [];
  const lines = rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );

  const turns = loaded.reduce((sum, { scenario }) => sum + scenario.turns.length, 0);
  const checks = loaded.reduce(
    (sum, { scenario }) => sum + scenario.turns.reduce((inner, turn) => inner + turn.checks.length, 0),
    0,
  );
  return [...lines, "", `Scenarios: ${loaded.length}. Turns: ${turns}. Checks: ${checks}.`].join("\n");
}

/** The command line after a parse. A path option is `null` if the command line does not give it. */
export interface ParsedArgs {
  readonly command: string | null;
  readonly dir: string | null;
  readonly recordings: string | null;
  readonly baseline: string | null;
  /** `true` for `--report` with no path: the default report file. */
  readonly report: string | true | null;
  readonly updateBaseline: boolean;
  readonly help: boolean;
  /** The first problem of the command line. */
  readonly problem: string | null;
}

const PATH_OPTIONS = ["dir", "recordings", "baseline"] as const;
type PathOption = (typeof PATH_OPTIONS)[number];

/** The options that only the run command accepts. */
const RUN_OPTIONS = ["--recordings", "--baseline", "--report", "--update-baseline"] as const;

/** Parses the command line. It does not read files. */
export function parseCliArgs(argv: readonly string[]): ParsedArgs {
  let command: string | null = null;
  const paths: Record<PathOption, string | null> = { dir: null, recordings: null, baseline: null };
  let report: string | true | null = null;
  let updateBaseline = false;
  let help = false;
  let problem: string | null = null;
  const runOptions = new Set<string>();

  const fail = (text: string): void => {
    problem ??= text;
  };

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    const pathOption = PATH_OPTIONS.find((name) => arg.startsWith(`--${name}=`));
    if (arg === "--help") {
      help = true;
    } else if (pathOption !== undefined) {
      const value = arg.slice(pathOption.length + 3);
      if (value === "") {
        fail(`The --${pathOption} option needs a path.`);
      }
      paths[pathOption] = value;
      if (pathOption !== "dir") {
        runOptions.add(`--${pathOption}`);
      }
    } else if (arg === "--report") {
      report = true;
      runOptions.add("--report");
    } else if (arg.startsWith("--report=")) {
      const value = arg.slice("--report=".length);
      if (value === "") {
        fail("The --report option needs a path.");
      }
      report = value;
      runOptions.add("--report");
    } else if (arg === "--update-baseline") {
      updateBaseline = true;
      runOptions.add("--update-baseline");
    } else if (arg.startsWith("--")) {
      fail(`Unknown option "${arg}".`);
    } else if (command === null) {
      command = arg;
    } else {
      fail(`Unexpected argument "${arg}".`);
    }
  }

  if (command !== null && command !== "run") {
    const runOnly = RUN_OPTIONS.find((option) => runOptions.has(option));
    if (runOnly !== undefined) {
      fail(`The ${runOnly} option is only for the run command.`);
    }
  }
  return { command, ...paths, report, updateBaseline, help, problem };
}

/** The files and directories of the run command, as absolute paths. `reportFile` is `null` if there is no report. */
export interface RunPaths {
  readonly scenariosDir: string;
  readonly recordingsDir: string;
  readonly baselineFile: string;
  readonly reportFile: string | null;
}

/** Gives the paths of the run command. A relative path starts from `cwd`. */
export function resolveRunPaths(args: ParsedArgs, cwd: string): RunPaths {
  const resolve = (value: string | null, fallback: string): string =>
    value === null ? fallback : path.resolve(cwd, value);
  return {
    scenariosDir: resolve(args.dir, DEFAULT_SCENARIOS_DIR),
    recordingsDir: resolve(args.recordings, DEFAULT_RECORDINGS_DIR),
    baselineFile: resolve(args.baseline, DEFAULT_BASELINE_FILE),
    reportFile: args.report === null ? null : args.report === true ? DEFAULT_REPORT_FILE : path.resolve(cwd, args.report),
  };
}

function hasRecordingProblem(suite: SuiteSummary): boolean {
  return suite.scenarios.some((scenario) => scenario.status === "bad_recording" || scenario.status === "not_recorded");
}

async function runListCommand(args: ParsedArgs, io: CliIo): Promise<number> {
  const dir = args.dir === null ? DEFAULT_SCENARIOS_DIR : path.resolve(io.cwd, args.dir);
  io.stdout(formatScenarioList(await loadScenarios(dir)));
  return CLI_EXIT_OK;
}

/**
 * The run command. It replays all scenarios, prints the result, and compares it with the baseline.
 * It writes the report only with `--report`, and the baseline only with `--update-baseline`.
 */
async function runRunCommand(args: ParsedArgs, io: CliIo): Promise<number> {
  const paths = resolveRunPaths(args, io.cwd);
  const suite = await runSuite({ scenariosDir: paths.scenariosDir, recordingsDir: paths.recordingsDir });

  let baseline: Baseline | null = null;
  let baselineProblem: string | null = null;
  try {
    baseline = await readBaseline(paths.baselineFile);
  } catch (err) {
    if (!(err instanceof BaselineFileError)) {
      throw err;
    }
    baselineProblem = err.message;
  }

  const gate = checkGate(suite, baseline);
  io.stdout(formatRunText(suite, gate));

  if (args.updateBaseline) {
    let next: Baseline;
    try {
      next = buildBaseline(suite);
    } catch (err) {
      if (!(err instanceof BaselineBuildError)) {
        throw err;
      }
      io.stderr(`${err.message}\nThe command did not change the baseline, and it did not write the report.`);
      return hasRecordingProblem(suite) ? CLI_EXIT_RECORDING_PROBLEM : CLI_EXIT_GATE_FAILED;
    }
    await writeBaseline(paths.baselineFile, next);
    io.stdout(`Wrote the baseline: ${paths.baselineFile}`);
    if (paths.reportFile !== null) {
      await writeReport(paths.reportFile, formatReport(suite, checkGate(suite, next)));
      io.stdout(`Wrote the report: ${paths.reportFile}`);
    }
    return CLI_EXIT_OK;
  }

  // Only a run without --update-baseline gives the hint: an update run already does what it says.
  const hint = updateBaselineHint(suite, gate);
  if (hint !== null) {
    io.stdout(`\n${hint}`);
  }
  if (baselineProblem !== null) {
    io.stderr(`${baselineProblem}\nThe gate cannot use this baseline file. Correct it, or write a new one with --update-baseline.`);
  }
  if (paths.reportFile !== null) {
    await writeReport(paths.reportFile, formatReport(suite, gate));
    io.stdout(`Wrote the report: ${paths.reportFile}`);
  }
  if (gate.recordingProblems.length > 0) {
    return CLI_EXIT_RECORDING_PROBLEM;
  }
  return gate.pass ? CLI_EXIT_OK : CLI_EXIT_GATE_FAILED;
}

/** Runs the eval command line and returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.help) {
    io.stdout(CLI_USAGE);
    return CLI_EXIT_OK;
  }
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }
  if (args.command === null) {
    io.stderr(CLI_USAGE);
    return CLI_EXIT_USAGE;
  }
  if (args.command !== "list" && args.command !== "run") {
    io.stderr(`Unknown command "${args.command}".\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }

  try {
    return args.command === "list" ? await runListCommand(args, io) : await runRunCommand(args, io);
  } catch (err) {
    if (err instanceof ScenarioLoadError) {
      io.stderr(err.message);
      return CLI_EXIT_INVALID_SCENARIOS;
    }
    throw err;
  }
}
