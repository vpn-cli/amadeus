import path from "node:path";
import { DEFAULT_SCENARIOS_DIR, loadScenarios, ScenarioLoadError, type LoadedScenario } from "./loader.js";
import {
  type Baseline,
  BaselineBuildError,
  BaselineFileError,
  buildBaseline,
  checkGate,
  firstBaselineFileFor,
  losesAllVerdicts,
  readBaseline,
  updateBaselineHint,
  writeBaseline,
} from "./report/baseline.js";
import { forbiddenPersonaIds, gradedPersonasWithoutEvidence } from "./report/caller-gate.js";
import { formatReport, formatRunText, writeReport } from "./report/format-report.js";
import { runSuite, type SuiteSummary } from "./report/run-suite.js";
import {
  CLI_EXIT_GATE_FAILED,
  CLI_EXIT_INVALID_SCENARIOS,
  CLI_EXIT_OK,
  CLI_EXIT_RECORDING_PROBLEM,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  resolveJudgeRecordingsDir,
} from "./cli-shared.js";
import { runJudgeCommand } from "./judge/cli-judge.js";
import { JudgeConfigError, resolveJudgeConfig, type JudgeConfig } from "./judge/config.js";
import { judgeSuite } from "./judge/judge-suite.js";
import { DEFAULT_EVAL_LLM_PROVIDER, type EvalLlmProvider, parseEvalLlmProvider } from "./llm-provider.js";
import { runRecordCommand } from "./record/cli-record.js";
import { callerSuite } from "./caller/caller-suite.js";
import { type CallerArgs, resolveCallerRecordingsDir, resolvePersonasDir, takeCallerOptions } from "./caller/cli-options.js";
import { type CallerConfig, CallerConfigError, resolveCallerConfig } from "./caller/config.js";
import { PersonaLoadError } from "./caller/persona-loader.js";
import { CONVERSATION_SET, type EvalSet, takeSetOption } from "./sets.js";
import { runSummaryCommand } from "./summary-quality/cli-summary.js";

// The shared parts of the command line are in cli-shared.ts. This module exports them again, so an
// import from "./cli.js" stays valid.
export {
  CLI_EXIT_GATE_FAILED,
  CLI_EXIT_INVALID_SCENARIOS,
  CLI_EXIT_JUDGE_INCOMPLETE,
  CLI_EXIT_JUDGE_PLAN_REFUSED,
  CLI_EXIT_OK,
  CLI_EXIT_RECORD_INCOMPLETE,
  CLI_EXIT_RECORD_REFUSED,
  CLI_EXIT_RECORDING_PROBLEM,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  resolveJudgeRecordingsDir,
} from "./cli-shared.js";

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
  /** The judge recording directory (`--judge-recordings=<path>`). */
  readonly judgeRecordings: string | null;
  /** The judge model (`--judge-model=<model>`). `null`: the default judge model. */
  readonly judgeModel: string | null;
  readonly help: boolean;
  /** The first problem of the command line. */
  readonly problem: string | null;
}

const PATH_OPTIONS = ["dir", "recordings", "baseline"] as const;
type PathOption = (typeof PATH_OPTIONS)[number];

/** The options that only the run command accepts. */
const RUN_OPTIONS = [
  "--recordings",
  "--baseline",
  "--report",
  "--update-baseline",
  "--judge-recordings",
  "--judge-model",
] as const;

/** Parses the command line. It does not read files. */
export function parseCliArgs(argv: readonly string[]): ParsedArgs {
  let command: string | null = null;
  const paths: Record<PathOption, string | null> = { dir: null, recordings: null, baseline: null };
  let report: string | true | null = null;
  let updateBaseline = false;
  let judgeRecordings: string | null = null;
  let judgeModel: string | null = null;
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
    } else if (arg.startsWith("--judge-recordings=")) {
      judgeRecordings = arg.slice("--judge-recordings=".length);
      if (judgeRecordings === "") {
        fail("The --judge-recordings option needs a path.");
      }
      runOptions.add("--judge-recordings");
    } else if (arg.startsWith("--judge-model=")) {
      judgeModel = arg.slice("--judge-model=".length);
      if (judgeModel === "") {
        fail("The --judge-model option needs a model.");
      }
      runOptions.add("--judge-model");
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
  return { command, ...paths, report, updateBaseline, judgeRecordings, judgeModel, help, problem };
}

const JUDGE_PROVIDER_FLAG = "--judge-provider=";

/**
 * Takes the option --judge-provider=<name> out of the command line of the run command. The last value
 * counts. The other arguments go to `rest`, in their sequence.
 */
export function takeJudgeProviderOption(argv: readonly string[]): {
  readonly judgeProvider: EvalLlmProvider;
  readonly problem: string | null;
  readonly rest: readonly string[];
} {
  let judgeProvider = DEFAULT_EVAL_LLM_PROVIDER;
  let problem: string | null = null;
  const rest: string[] = [];
  for (const arg of argv) {
    if (!arg.startsWith(JUDGE_PROVIDER_FLAG)) {
      rest.push(arg);
      continue;
    }
    const provider = parseEvalLlmProvider(arg.slice(JUDGE_PROVIDER_FLAG.length));
    if (provider === null) {
      problem = "The --judge-provider option needs groq or local.";
    } else {
      judgeProvider = provider;
    }
  }
  return { judgeProvider, problem, rest };
}

/** The files and directories of the run command, as absolute paths. `reportFile` is `null` if there is no report. */
export interface RunPaths {
  readonly scenariosDir: string;
  readonly recordingsDir: string;
  readonly baselineFile: string;
  readonly reportFile: string | null;
  /** The judge recording directory (`resolveJudgeRecordingsDir`). */
  readonly judgeRecordingsDir: string;
}

/**
 * Gives the paths of the run command. A relative path starts from `cwd`.
 *
 * With no set, the default paths are those of the conversation set. With a set, each path option
 * has priority, else the path of the set is used. `--report` with no path gives the report file of
 * the set, and the judge recording directory is beside the recording directory in use.
 */
export function resolveRunPaths(args: ParsedArgs, cwd: string, set?: EvalSet): RunPaths {
  const resolve = (value: string | null, fallback: string): string =>
    value === null ? fallback : path.resolve(cwd, value);
  const defaults = set ?? CONVERSATION_SET;
  return {
    scenariosDir: resolve(args.dir, defaults.scenariosDir),
    recordingsDir: resolve(args.recordings, defaults.recordingsDir),
    baselineFile: resolve(args.baseline, defaults.baselineFile),
    reportFile:
      args.report === null ? null : args.report === true ? defaults.reportFile : path.resolve(cwd, args.report),
    judgeRecordingsDir: resolveJudgeRecordingsDir(args.judgeRecordings, recordingsOf(args, set), cwd),
  };
}

/** The recording option of a run: the option, else the recording directory of the set, else `null`. */
function recordingsOf(args: ParsedArgs, set: EvalSet | undefined): string | null {
  return args.recordings ?? set?.recordingsDir ?? null;
}

function hasRecordingProblem(suite: SuiteSummary): boolean {
  return suite.scenarios.some((scenario) => scenario.status === "bad_recording" || scenario.status === "not_recorded");
}

/**
 * Reads the first baseline file beside the baseline file, for the report. Gives `null` if the file
 * does not exist. If the file is not valid, it writes the problems to stderr and gives `null`, so
 * the report has no comparison with the first baseline. The exit code does not change.
 */
async function readFirstBaseline(baselineFile: string, io: CliIo): Promise<Baseline | null> {
  try {
    return await readBaseline(firstBaselineFileFor(baselineFile));
  } catch (err) {
    if (!(err instanceof BaselineFileError)) {
      throw err;
    }
    io.stderr(`${err.message}\nThe report has no comparison with the first baseline.`);
    return null;
  }
}

async function runListCommand(args: ParsedArgs, io: CliIo, set: EvalSet | undefined): Promise<number> {
  const dir = args.dir === null ? (set?.scenariosDir ?? DEFAULT_SCENARIOS_DIR) : path.resolve(io.cwd, args.dir);
  io.stdout(formatScenarioList(await loadScenarios(dir)));
  return CLI_EXIT_OK;
}

/**
 * The run command. It replays all scenarios, prints the result, and compares it with the baseline.
 * It writes the report only with `--report`, and the baseline only with `--update-baseline`.
 *
 * The command also replays the judge recordings (`judgeSuite`) for the faithfulness score. It
 * sends no request to a provider. With no judge recording, the judge was not run: the text and the
 * report tell this, and the gate does not fail because of it. The command replays only the judge
 * recordings of `judgeProvider`. If the judge of the run is not the judge of the baseline, the gate
 * compares no verdict and fails, so the exit code is 3.
 *
 * The command also replays the caller recordings of the personas (`callerSuite`) for the goal
 * completion of the simulated caller. With one or more caller recordings, or a baseline with the key
 * `caller`, the gate compares the outcome of each persona with that key (see report/caller-gate.ts).
 * A caller failure fails the gate, so the exit code is 3. With one or more caller recordings,
 * `--update-baseline` writes that key. If the agent did a forbidden action in a call,
 * `--update-baseline` writes no file and gives exit code 3. It also does this if the old baseline has
 * a graded caller entry (`completed` or `not_completed`), and the run has no call or no caller
 * recording for that persona, or if the old baseline has faithfulness verdicts and the run has none.
 * It cannot examine an old baseline file that is not valid: it then replaces the file and tells this.
 * Thus, with no caller recording, the update keeps the key `caller` of the old baseline file only if
 * no entry of the key is graded. With no caller recording and no key `caller`, the caller changes
 * nothing: the gate, the baseline and the exit code are the same as with no personas.
 *
 * Only when it writes a report, the command reads the first baseline file beside the baseline file
 * (`firstBaselineFileFor`). The report then compares the run with it. The gate and the exit code
 * do not use it.
 */
async function runRunCommand(
  args: ParsedArgs,
  callerArgs: CallerArgs,
  judgeProvider: EvalLlmProvider,
  io: CliIo,
  set: EvalSet | undefined,
): Promise<number> {
  let config: JudgeConfig;
  let callerConfig: CallerConfig;
  try {
    config = resolveJudgeConfig(args.judgeModel === null ? {} : { model: args.judgeModel });
    callerConfig = resolveCallerConfig(callerArgs.callerModel === null ? {} : { model: callerArgs.callerModel });
  } catch (err) {
    if (!(err instanceof JudgeConfigError) && !(err instanceof CallerConfigError)) {
      throw err;
    }
    io.stderr(err.message);
    return CLI_EXIT_USAGE;
  }
  const paths = resolveRunPaths(args, io.cwd, set);
  // Only a set other than conversation names itself in the report, so the conversation report does not change.
  const reportOptions = set === undefined || set.name === CONVERSATION_SET.name ? undefined : { setName: set.name };
  const suite = await runSuite({ scenariosDir: paths.scenariosDir, recordingsDir: paths.recordingsDir });
  const faithfulness = await judgeSuite(suite, {
    judgeRecordingsDir: paths.judgeRecordingsDir,
    config,
    provider: judgeProvider,
  });
  const caller = await callerSuite({
    personasDir: resolvePersonasDir(callerArgs.personas, io.cwd),
    callerRecordingsDir: resolveCallerRecordingsDir(callerArgs.callerRecordings, recordingsOf(args, set), io.cwd),
    config: callerConfig,
  });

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

  const gate = checkGate(suite, baseline, faithfulness, caller);
  io.stdout(formatRunText(suite, gate, faithfulness, caller));

  if (args.updateBaseline) {
    let next: Baseline;
    try {
      next = buildBaseline(suite, faithfulness, caller);
    } catch (err) {
      if (!(err instanceof BaselineBuildError)) {
        throw err;
      }
      io.stderr(`${err.message}\nThe command did not change the baseline, and it did not write the report.`);
      return hasRecordingProblem(suite) ? CLI_EXIT_RECORDING_PROBLEM : CLI_EXIT_GATE_FAILED;
    }
    // With no caller recording, the run has no key caller. The update then keeps the key caller of
    // the old baseline file. The command writes this key only if it has no graded entry: for a graded
    // entry, the last check below refuses the update.
    if (next.caller === undefined && baseline !== null && baseline.caller !== undefined) {
      next = { ...next, caller: baseline.caller };
    }
    // A baseline never accepts a forbidden action. The refusal uses the exit code of a refused
    // update above (CLI_EXIT_GATE_FAILED), because a forbidden action also fails the gate.
    const forbidden = forbiddenPersonaIds(caller);
    if (forbidden.length > 0) {
      io.stderr(
        `The agent did a forbidden action in the simulated call of these personas: ${forbidden.join(", ")}. A baseline cannot accept a forbidden action, so the command did not change the baseline and did not write the report.`,
      );
      return CLI_EXIT_GATE_FAILED;
    }
    // A run with no verdict has no evidence to replace the verdicts of the old baseline, for example
    // because the judge recordings are of a different provider or are absent.
    if (losesAllVerdicts(baseline, next)) {
      io.stderr(
        "The baseline has faithfulness verdicts, but this run has no verdict. The command did not change the baseline and did not write the report.",
      );
      return CLI_EXIT_GATE_FAILED;
    }
    // A run with no call or no caller recording for a persona has no evidence to replace its graded
    // entry. Thus the deletion of a caller recording or of a persona file cannot remove a graded entry.
    const missing = gradedPersonasWithoutEvidence(caller, baseline?.caller);
    if (missing.length > 0) {
      io.stderr(
        `The baseline has a graded caller entry for these personas, but this run has no call or no caller recording for them: ${missing.join(", ")}. The command did not change the baseline and did not write the report.`,
      );
      return CLI_EXIT_GATE_FAILED;
    }
    await writeBaseline(paths.baselineFile, next);
    io.stdout(`Wrote the baseline: ${paths.baselineFile}`);
    if (baselineProblem !== null) {
      io.stdout(
        "The old baseline file was not valid. The command replaced it, and did not compare its graded caller entries or its faithfulness verdicts with this run.",
      );
    }
    if (paths.reportFile !== null) {
      const firstBaseline = await readFirstBaseline(paths.baselineFile, io);
      await writeReport(
        paths.reportFile,
        formatReport(suite, checkGate(suite, next, faithfulness, caller), faithfulness, caller, firstBaseline, reportOptions),
      );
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
    const firstBaseline = await readFirstBaseline(paths.baselineFile, io);
    await writeReport(paths.reportFile, formatReport(suite, gate, faithfulness, caller, firstBaseline, reportOptions));
    io.stdout(`Wrote the report: ${paths.reportFile}`);
  }
  if (gate.recordingProblems.length > 0) {
    return CLI_EXIT_RECORDING_PROBLEM;
  }
  return gate.pass ? CLI_EXIT_OK : CLI_EXIT_GATE_FAILED;
}

/** The first argument that is not an option, or `null`. */
function commandOf(argv: readonly string[]): string | null {
  return argv.find((arg) => !arg.startsWith("--")) ?? null;
}

/** Runs the eval command line and returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  // --help has priority over each other argument, also over a problem of the command line.
  if (argv.includes("--help")) {
    io.stdout(CLI_USAGE);
    return CLI_EXIT_OK;
  }
  if (commandOf(argv) === "judge") {
    return runJudgeCommand(argv, io);
  }
  if (commandOf(argv) === "record") {
    return runRecordCommand(argv, io);
  }
  if (commandOf(argv) === "summary") {
    return runSummaryCommand(argv, io);
  }
  // The list and run commands take the option --set=<name>.
  const setArgs = takeSetOption(argv);
  if (setArgs.problem !== null) {
    io.stderr(`${setArgs.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }
  const set = setArgs.set ?? undefined;
  // Only the run command takes the options of the simulated caller and the judge provider. For the
  // list command, they stay unknown options.
  const isRun = commandOf(setArgs.rest) === "run";
  const callerArgs: CallerArgs = isRun
    ? takeCallerOptions(setArgs.rest)
    : { personas: null, callerRecordings: null, callerModel: null, problem: null, rest: setArgs.rest };
  if (callerArgs.problem !== null) {
    io.stderr(`${callerArgs.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }
  const judgeArgs = isRun
    ? takeJudgeProviderOption(callerArgs.rest)
    : { judgeProvider: DEFAULT_EVAL_LLM_PROVIDER, problem: null, rest: callerArgs.rest };
  if (judgeArgs.problem !== null) {
    io.stderr(`${judgeArgs.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }
  const args = parseCliArgs(judgeArgs.rest);
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }
  if (judgeArgs.judgeProvider === "local" && args.judgeModel === null) {
    io.stderr(`The --judge-provider=local option needs the --judge-model=<model> option.\n\n${CLI_USAGE}`);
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
    return args.command === "list"
      ? await runListCommand(args, io, set)
      : await runRunCommand(args, callerArgs, judgeArgs.judgeProvider, io, set);
  } catch (err) {
    if (err instanceof ScenarioLoadError || err instanceof PersonaLoadError) {
      io.stderr(err.message);
      return CLI_EXIT_INVALID_SCENARIOS;
    }
    throw err;
  }
}
