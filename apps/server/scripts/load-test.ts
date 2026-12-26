/**
 * The command line of the load test (`pnpm load-test` at the repo root).
 * One measurement run: it increases the number of concurrent calls N by the step plan until the pass rule fails
 * or a limit stops the search. It writes one run file, and then the capacity report from all run files.
 * Each step starts its own server child process and stops it at the end of the step, also after an error.
 */
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { FixtureError, type FixtureFrames, wavToFrames } from "./load-test/frames.js";
import { readMachineInfo, sampleCpuLoadPercent } from "./load-test/machine.js";
import {
  DEFAULT_STEP_PLAN,
  DEFAULT_TIME_LIMIT_MS,
  HARD_TIME_LIMIT_MS,
  STEP_OVERHEAD_MS,
  type StepPlanConfig,
  nextCallCount,
  stepFitsTimeLimit,
  validateStepPlan,
} from "./load-test/plan.js";
import { renderCapacityReport } from "./load-test/report.js";
import { PASS_RULE, evaluateStep } from "./load-test/rule.js";
import {
  LoadTestInputError,
  type LoadTestRun,
  type LoadTestStep,
  RUN_NAME_PATTERN,
  buildRunResult,
  defaultRunName,
  parseLoadTestRun,
  serializeLoadTestRun,
} from "./load-test/run-file.js";
import { SERVER_ENV_FIXED } from "./load-test/server-process.js";
import { RAMP_MS, SETTLE_MS, type StepOptions, type StepRun, runStep } from "./load-test/step.js";
import type { AffinityResult, MachineInfo } from "./load-test/types.js";

export const LOAD_TEST_EXIT_OK = 0;
export const LOAD_TEST_EXIT_ERROR = 1;
export const LOAD_TEST_EXIT_USAGE = 2;
export const LOAD_TEST_EXIT_TIME_LIMIT = 3;

export const DEFAULT_RUNS_DIR = "docs/capacity-runs";
export const DEFAULT_REPORT_FILE = "docs/capacity-report.md";
export const DEFAULT_FIXTURE = "fixtures/audio/speech-normal.wav";
export const DEFAULT_WINDOW_MS = 30000;

const MAX_CPU_INDEX = 30;
/** The largest number of logical processors of --cpus, and the largest value of --vad-workers. */
const MAX_CPU_COUNT = 16;
const MAX_VAD_WORKERS = 16;

export const LOAD_TEST_USAGE = [
  "Usage: pnpm load-test [options]",
  "",
  "Do one measurement run of the load test. Each step starts the server as a child process with the fake",
  "STT, LLM and TTS adapters and the real Silero VAD, and drives N concurrent calls with real-time mic audio.",
  "N goes up by the step plan until the pass rule fails or a limit stops the search.",
  "The command writes one run file, and then the report from all run files of the runs directory.",
  "A relative path starts from the repo root.",
  "",
  "Options:",
  "  --help                 Print this text.",
  "  --report-only          Write the report from the run files. Do no measurement.",
  "  --name=<run name>      The name of the run file (default: load-test-YYYYMMDD-HHMMSS in UTC).",
  "                         Lower-case letters, digits and '-', 1 to 64 characters.",
  `  --runs-dir=<dir>       The directory of the run files (default: ${DEFAULT_RUNS_DIR}).`,
  `  --report-file=<path>   The report file (default: ${DEFAULT_REPORT_FILE}).`,
  "  --note-file=<path>     A text file. Its trimmed text is the note of the run.",
  `  --fixture=<wav>        The mic audio of each call: 16000 Hz, mono, PCM16 (default: ${DEFAULT_FIXTURE}).`,
  `  --start=<n>            The number of calls of the first step (default: ${DEFAULT_STEP_PLAN.start}).`,
  `  --factor=<n>           The multiplier between steps until a step fails (default: ${DEFAULT_STEP_PLAN.factor}).`,
  `  --max=<n>              The largest number of calls of a step (default: ${DEFAULT_STEP_PLAN.max}).`,
  `  --resolution=<n>       The search stops when the failed N minus the passed N is this value or less (default: ${DEFAULT_STEP_PLAN.resolution}).`,
  `  --window-ms=<n>        The measurement window of each step, not shorter than the fixture (default: ${DEFAULT_WINDOW_MS}).`,
  "  --affinity=one-core|none  Limit the server process to one logical processor, or not (default: one-core).",
  `  --cpu=<index>          The logical processor of the core limit, 0 to ${MAX_CPU_INDEX} (default: 0).`,
  `  --cpus=<list|n>        The logical processors of the core limit, in place of --cpu. A list with commas gives`,
  `                         1 to ${MAX_CPU_COUNT} different indexes from 0 to ${MAX_CPU_INDEX} (for example 0,2,4). A number n with no comma`,
  `                         gives the n logical processors 0 to n-1 (1 to ${MAX_CPU_COUNT}). Not with --cpu or --affinity=none.`,
  `  --vad-workers=<n>      The number of Silero VAD workers of the server (VAD_WORKERS), 0 to ${MAX_VAD_WORKERS} (default: 0).`,
  "                         With 0 the inference is on the main thread of the server.",
  `  --time-limit-ms=<n>    The time limit of the run. A step starts only if it can end in the limit (default and maximum: ${DEFAULT_TIME_LIMIT_MS}).`,
  "",
  "Exit codes:",
  `  ${LOAD_TEST_EXIT_OK}  The run file and the report were written (also when a step failed the pass rule).`,
  `  ${LOAD_TEST_EXIT_ERROR}  A step had an error. No run file and no report were written.`,
  `  ${LOAD_TEST_EXIT_USAGE}  A usage error, or a run file that does not parse. No step was started.`,
  `  ${LOAD_TEST_EXIT_TIME_LIMIT}  The run went over the hard time limit of ${HARD_TIME_LIMIT_MS} ms and was stopped.`,
].join("\n");

export interface LoadTestIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly repoRoot: string;
  readonly now: () => number;
  readonly wallNow: () => Date;
  readonly readBytes: (file: string) => Promise<Uint8Array>;
  readonly readText: (file: string) => Promise<string>;
  readonly writeText: (file: string, text: string) => Promise<void>;
  readonly exists: (file: string) => Promise<boolean>;
  readonly listDir: (dir: string) => Promise<readonly string[]>;
  readonly runStep: (options: StepOptions) => Promise<StepRun>;
  readonly readMachine: () => Promise<MachineInfo>;
}

/** A usage error: exit code 2, and no step starts. */
class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

interface CliOptions {
  readonly help: boolean;
  readonly reportOnly: boolean;
  readonly name: string | null;
  readonly runsDir: string;
  readonly reportFile: string;
  readonly noteFile: string | null;
  readonly fixture: string;
  readonly plan: StepPlanConfig;
  readonly windowMs: number;
  readonly affinity: "one-core" | "none";
  /** The lowest index of cpuIndexes. */
  readonly cpuIndex: number;
  /** The sorted logical processors of the core limit: the list of --cpus, or [--cpu]. */
  readonly cpuIndexes: readonly number[];
  readonly vadWorkers: number;
  readonly timeLimitMs: number;
}

const FLAG_OPTIONS = new Set(["--help", "--report-only"]);
const VALUE_OPTIONS = new Set([
  "--name",
  "--runs-dir",
  "--report-file",
  "--note-file",
  "--fixture",
  "--start",
  "--factor",
  "--max",
  "--resolution",
  "--window-ms",
  "--affinity",
  "--cpu",
  "--cpus",
  "--vad-workers",
  "--time-limit-ms",
]);

function integerOf(option: string, text: string): number {
  if (!/^-?\d+$/.test(text)) throw new UsageError(`${option} must be an integer, got '${text}'.`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new UsageError(`${option} must be an integer, got '${text}'.`);
  return value;
}

/**
 * The sorted logical processors of a --cpus value. A list with commas gives its indexes. A number n with no comma
 * gives the processors 0 to n-1.
 */
function cpuListOf(text: string): number[] {
  if (!text.includes(",")) {
    if (!/^\d+$/.test(text)) throw new UsageError(`--cpus must be a list of processor indexes or a number of processors, got '${text}'.`);
    const n = Number(text);
    if (n < 1 || n > MAX_CPU_COUNT) {
      throw new UsageError(`--cpus=<n> must be a number of logical processors from 1 to ${MAX_CPU_COUNT}, got ${text}.`);
    }
    return Array.from({ length: n }, (_, index) => index);
  }
  const parts = text.split(",");
  if (parts.length > MAX_CPU_COUNT) throw new UsageError(`--cpus must list ${MAX_CPU_COUNT} processors or less, got ${parts.length}.`);
  const indexes: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) throw new UsageError(`--cpus must be a list of integers with commas, got '${text}'.`);
    const index = Number(part);
    if (index > MAX_CPU_INDEX) throw new UsageError(`Each index of --cpus must be from 0 to ${MAX_CPU_INDEX}, got ${part}.`);
    if (indexes.includes(index)) throw new UsageError(`--cpus has the index ${index} 2 times.`);
    indexes.push(index);
  }
  return indexes.sort((a, b) => a - b);
}

function parseArgs(argv: readonly string[]): CliOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (const arg of argv) {
    if (arg === "--") continue;
    if (FLAG_OPTIONS.has(arg)) {
      flags.add(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const key = equals > 0 ? arg.slice(0, equals) : arg;
    if (!VALUE_OPTIONS.has(key)) throw new UsageError(`Unknown option '${arg}'.`);
    if (equals < 0) throw new UsageError(`The option ${key} needs a value: ${key}=<value>.`);
    const value = arg.slice(equals + 1);
    if (value.length === 0) throw new UsageError(`The option ${key} needs a value: ${key}=<value>.`);
    values.set(key, value);
  }

  const intOr = (key: string, fallback: number): number => {
    const text = values.get(key);
    return text === undefined ? fallback : integerOf(key, text);
  };
  const plan: StepPlanConfig = {
    start: intOr("--start", DEFAULT_STEP_PLAN.start),
    factor: intOr("--factor", DEFAULT_STEP_PLAN.factor),
    max: intOr("--max", DEFAULT_STEP_PLAN.max),
    resolution: intOr("--resolution", DEFAULT_STEP_PLAN.resolution),
  };
  const planProblem = validateStepPlan(plan);
  if (planProblem !== null) throw new UsageError(`The step plan is not valid: ${planProblem}.`);

  const name = values.get("--name") ?? null;
  if (name !== null && !RUN_NAME_PATTERN.test(name)) {
    throw new UsageError(`The run name '${name}' is not valid: use lower-case letters, digits and '-', 1 to 64 characters, no '-' at the start.`);
  }

  const affinityText = values.get("--affinity") ?? "one-core";
  if (affinityText !== "one-core" && affinityText !== "none") {
    throw new UsageError(`--affinity must be one-core or none, got '${affinityText}'.`);
  }
  const cpuIndex = intOr("--cpu", 0);
  if (cpuIndex < 0 || cpuIndex > MAX_CPU_INDEX) throw new UsageError(`--cpu must be from 0 to ${MAX_CPU_INDEX}, got ${cpuIndex}.`);
  const cpusText = values.get("--cpus");
  if (cpusText !== undefined && values.has("--cpu")) throw new UsageError("Give --cpus or --cpu, not both.");
  if (cpusText !== undefined && affinityText === "none") throw new UsageError("--cpus needs a core limit: do not give it with --affinity=none.");
  const cpuIndexes = cpusText === undefined ? [cpuIndex] : cpuListOf(cpusText);

  const vadWorkers = intOr("--vad-workers", 0);
  if (vadWorkers < 0 || vadWorkers > MAX_VAD_WORKERS) {
    throw new UsageError(`--vad-workers must be from 0 to ${MAX_VAD_WORKERS}, got ${vadWorkers}.`);
  }

  const windowMs = intOr("--window-ms", DEFAULT_WINDOW_MS);
  if (windowMs < 1) throw new UsageError(`--window-ms must be 1 or more, got ${windowMs}.`);
  const timeLimitMs = intOr("--time-limit-ms", DEFAULT_TIME_LIMIT_MS);
  if (timeLimitMs < 1) throw new UsageError(`--time-limit-ms must be 1 or more, got ${timeLimitMs}.`);
  if (timeLimitMs > DEFAULT_TIME_LIMIT_MS) {
    throw new UsageError(`--time-limit-ms must be ${DEFAULT_TIME_LIMIT_MS} or less, got ${timeLimitMs}.`);
  }

  return {
    help: flags.has("--help"),
    reportOnly: flags.has("--report-only"),
    name,
    runsDir: values.get("--runs-dir") ?? DEFAULT_RUNS_DIR,
    reportFile: values.get("--report-file") ?? DEFAULT_REPORT_FILE,
    noteFile: values.get("--note-file") ?? null,
    fixture: values.get("--fixture") ?? DEFAULT_FIXTURE,
    plan,
    windowMs,
    affinity: affinityText,
    cpuIndex: cpuIndexes[0] ?? cpuIndex,
    cpuIndexes,
    vadWorkers,
    timeLimitMs,
  };
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { readonly code?: unknown }).code === "ENOENT";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The run files of the directory, sorted by file name. A directory that does not exist has no run file. */
async function loadRuns(io: LoadTestIo, runsDir: string): Promise<LoadTestRun[]> {
  let names: readonly string[];
  try {
    names = await io.listDir(runsDir);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const runs: LoadTestRun[] = [];
  for (const name of [...names].filter((file) => file.endsWith(".json")).sort()) {
    const file = path.resolve(runsDir, name);
    const text = await io.readText(file);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new LoadTestInputError(`${file}: not valid JSON: ${errorText(error)}`);
    }
    runs.push(parseLoadTestRun(raw, file));
  }
  return runs;
}

async function writeReport(io: LoadTestIo, runsDir: string, reportFile: string): Promise<void> {
  const runs = await loadRuns(io, runsDir);
  await io.writeText(reportFile, renderCapacityReport(runs));
  io.stdout(`Wrote ${reportFile}`);
}

async function reportOnly(io: LoadTestIo, runsDir: string, reportFile: string): Promise<number> {
  const runs = await loadRuns(io, runsDir);
  if (runs.length === 0) throw new UsageError(`No run file (*.json) in ${runsDir}. Do a measurement first.`);
  await io.writeText(reportFile, renderCapacityReport(runs));
  io.stdout(`Wrote ${reportFile}`);
  return LOAD_TEST_EXIT_OK;
}

async function readFixture(io: LoadTestIo, file: string): Promise<FixtureFrames> {
  let bytes: Uint8Array;
  try {
    bytes = await io.readBytes(file);
  } catch (error) {
    throw new UsageError(`Cannot read the fixture ${file}: ${errorText(error)}`);
  }
  try {
    return wavToFrames(bytes);
  } catch (error) {
    if (error instanceof FixtureError) throw new UsageError(`The fixture ${file} cannot be used: ${error.message}`);
    throw error;
  }
}

function slashPath(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join("/");
}

/** The affinity of step 1. limited is true only if each step had the core limit. */
function runAffinity(steps: readonly StepRun[], requested: "one-core" | "none"): AffinityResult {
  const first = steps[0];
  if (first === undefined) {
    return { requested, limited: false, method: "none", cpuIndex: null, detail: "no step ran" };
  }
  return { ...first.affinity, limited: steps.every((step) => step.affinity.limited) };
}

async function measure(argv: readonly string[], options: CliOptions, io: LoadTestIo): Promise<number> {
  const startMs = io.now();
  const startedAt = io.wallNow();
  const name = options.name ?? defaultRunName(startedAt);
  const runsDir = path.resolve(io.repoRoot, options.runsDir);
  const reportFile = path.resolve(io.repoRoot, options.reportFile);
  const runFile = path.resolve(runsDir, `${name}.json`);
  if (await io.exists(runFile)) {
    throw new UsageError(`The run file ${runFile} exists. Give a different --name.`);
  }

  const fixturePath = path.resolve(io.repoRoot, options.fixture);
  const fixture = await readFixture(io, fixturePath);
  if (options.windowMs < fixture.durationMs) {
    throw new UsageError(
      `--window-ms (${options.windowMs}) must be equal to or more than the length of the fixture (${fixture.durationMs} ms).`,
    );
  }
  if (!stepFitsTimeLimit(0, options.windowMs, options.timeLimitMs)) {
    throw new UsageError(
      `--time-limit-ms (${options.timeLimitMs}) is too short for one step: the window (${options.windowMs} ms) plus ${STEP_OVERHEAD_MS} ms.`,
    );
  }

  let note: string | null = null;
  if (options.noteFile !== null) {
    const noteFile = path.resolve(io.repoRoot, options.noteFile);
    try {
      note = (await io.readText(noteFile)).trim();
    } catch (error) {
      throw new UsageError(`Cannot read the note file ${noteFile}: ${errorText(error)}`);
    }
  }

  // The report uses all run files. A run file that does not parse, or a different rule, stops the run before step 1.
  const earlier = await loadRuns(io, runsDir);
  for (const run of earlier) {
    if (!isDeepStrictEqual(run.rule, PASS_RULE)) {
      throw new UsageError(`The run file of '${run.name}' in ${runsDir} has a different pass rule. Use a different --runs-dir.`);
    }
  }

  const machine = await io.readMachine();
  const steps: LoadTestStep[] = [];
  const stepRuns: StepRun[] = [];
  for (;;) {
    const calls = nextCallCount(options.plan, steps);
    if (calls === null) break;
    if (!stepFitsTimeLimit(io.now() - startMs, options.windowMs, options.timeLimitMs)) break;
    const index = steps.length + 1;
    let run: StepRun;
    try {
      run = await io.runStep({
        calls,
        fixture,
        windowMs: options.windowMs,
        affinity: options.affinity,
        cpuIndex: options.cpuIndex,
        cpuIndexes: options.cpuIndexes,
        vadWorkers: options.vadWorkers,
        rule: PASS_RULE,
      });
    } catch (error) {
      io.stderr(`Step ${index} (calls=${calls}) had an error: ${errorText(error)}`);
      io.stderr("No run file and no report were written.");
      return LOAD_TEST_EXIT_ERROR;
    }
    const verdict = evaluateStep(run.stats, PASS_RULE);
    stepRuns.push(run);
    steps.push({ calls, serverPid: run.serverPid, passed: verdict.passed, failures: verdict.failures, stats: run.stats });
    const failed = verdict.failures.length === 0 ? "none" : verdict.failures.map((failure) => failure.code).join(",");
    io.stdout(`step ${index}: calls=${calls} verdict=${verdict.passed ? "pass" : "fail"} failed=${failed}`);
  }

  const run: LoadTestRun = {
    version: 1,
    name,
    startedAt: startedAt.toISOString(),
    durationMs: Math.round(io.now() - startMs),
    command: ["pnpm load-test", ...argv.filter((arg) => arg !== "--")].join(" "),
    note,
    machine,
    affinity: runAffinity(stepRuns, options.affinity),
    config: {
      fixture: slashPath(io.repoRoot, fixturePath),
      fixtureMs: fixture.durationMs,
      windowMs: options.windowMs,
      rampMs: RAMP_MS,
      settleMs: SETTLE_MS,
      timeLimitMs: options.timeLimitMs,
      plan: options.plan,
      serverEnv: SERVER_ENV_FIXED,
      vadWorkers: options.vadWorkers,
    },
    rule: PASS_RULE,
    steps,
    result: buildRunResult(options.plan, steps),
  };
  await io.writeText(runFile, serializeLoadTestRun(run));
  io.stdout(`Wrote ${runFile}`);
  await writeReport(io, runsDir, reportFile);
  io.stdout(`Result of this run: ${run.result.maxPassingCalls}`);
  return LOAD_TEST_EXIT_OK;
}

async function run(argv: readonly string[], io: LoadTestIo): Promise<number> {
  const options = parseArgs(argv);
  if (options.help) {
    io.stdout(LOAD_TEST_USAGE);
    return LOAD_TEST_EXIT_OK;
  }
  if (options.reportOnly) {
    return reportOnly(io, path.resolve(io.repoRoot, options.runsDir), path.resolve(io.repoRoot, options.reportFile));
  }
  return measure(argv, options, io);
}

/** Runs the load test command and returns the exit code. */
export async function runLoadTestCli(argv: readonly string[], io: LoadTestIo): Promise<number> {
  try {
    return await run(argv, io);
  } catch (error) {
    if (error instanceof UsageError || error instanceof LoadTestInputError) {
      io.stderr(error.message);
      if (error instanceof UsageError) io.stderr("Run pnpm load-test --help for the options.");
      return LOAD_TEST_EXIT_USAGE;
    }
    if (isNotFound(error)) {
      io.stderr(`File not found: ${errorText(error)}`);
      return LOAD_TEST_EXIT_USAGE;
    }
    throw error;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

const nodeIo: LoadTestIo = {
  stdout: (text) => console.log(text),
  stderr: (text) => console.error(text),
  repoRoot: REPO_ROOT,
  now: () => performance.now(),
  wallNow: () => new Date(),
  readBytes: async (file) => new Uint8Array(await readFile(file)),
  readText: (file) => readFile(file, "utf8"),
  writeText: async (file, text) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, "utf8");
  },
  exists: async (file) => {
    try {
      await access(file);
      return true;
    } catch {
      return false;
    }
  },
  listDir: (dir) => readdir(dir),
  runStep: (options) => runStep(options),
  readMachine: async () => readMachineInfo(await sampleCpuLoadPercent()),
};

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain = process.platform === "win32" ? entryPath.toLowerCase() === selfPath.toLowerCase() : entryPath === selfPath;

if (isMain) {
  // The hard time limit of one run. The exit handler of server-process.ts then stops the child processes.
  const hardLimit = setTimeout(() => {
    console.error(`The run went over the hard time limit of ${HARD_TIME_LIMIT_MS} ms. It was stopped.`);
    process.exit(LOAD_TEST_EXIT_TIME_LIMIT);
  }, HARD_TIME_LIMIT_MS);
  hardLimit.unref();
  const onSignal = (): void => {
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const finish = (code: number): void => {
    clearTimeout(hardLimit);
    process.exitCode = code;
    // A socket or a timer that stays open must not keep the process alive after the end of the run.
    setTimeout(() => process.exit(code), 5000).unref();
  };
  runLoadTestCli(process.argv.slice(2), nodeIo).then(finish, (error: unknown) => {
    console.error("The load test failed:", error);
    finish(LOAD_TEST_EXIT_ERROR);
  });
}
