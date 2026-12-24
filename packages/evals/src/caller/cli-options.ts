import path from "node:path";
import { DEFAULT_PERSONAS_DIR } from "./persona-loader.js";
import { DEFAULT_CALLER_RECORDINGS_DIR } from "./record-replay.js";

/** The options of the simulated caller on the command line of the run command. */
export interface CallerArgs {
  /** The persona directory (`--personas=<path>`). */
  readonly personas: string | null;
  /** The caller recording directory (`--caller-recordings=<path>`). */
  readonly callerRecordings: string | null;
  /** The caller model (`--caller-model=<model>`). `null`: the default caller model. */
  readonly callerModel: string | null;
  /** The first problem of the caller options. */
  readonly problem: string | null;
  /** The other arguments, in their sequence. */
  readonly rest: readonly string[];
}

type CallerOptionName = "personas" | "callerRecordings" | "callerModel";

const CALLER_OPTIONS: readonly { readonly flag: string; readonly name: CallerOptionName; readonly problem: string }[] = [
  { flag: "--personas=", name: "personas", problem: "The --personas option needs a path." },
  { flag: "--caller-recordings=", name: "callerRecordings", problem: "The --caller-recordings option needs a path." },
  { flag: "--caller-model=", name: "callerModel", problem: "The --caller-model option needs a model." },
];

/**
 * Takes the options of the simulated caller out of the command line of the run command. It does
 * not read files. The other arguments go to `rest`, in their sequence.
 */
export function takeCallerOptions(argv: readonly string[]): CallerArgs {
  const values: Record<CallerOptionName, string | null> = { personas: null, callerRecordings: null, callerModel: null };
  let problem: string | null = null;
  const rest: string[] = [];
  for (const arg of argv) {
    const option = CALLER_OPTIONS.find((candidate) => arg.startsWith(candidate.flag));
    if (option === undefined) {
      rest.push(arg);
      continue;
    }
    const value = arg.slice(option.flag.length);
    if (value === "") {
      problem ??= option.problem;
    }
    values[option.name] = value;
  }
  return { ...values, problem, rest };
}

/**
 * The persona directory, as an absolute path. A relative path starts from `cwd`.
 * - `personas` is given: that directory.
 * - Else `dir` (the scenario directory) is given: the directory `personas` beside it.
 * - Else: `DEFAULT_PERSONAS_DIR`.
 */
export function resolvePersonasDir(personas: string | null, dir: string | null, cwd: string): string {
  if (personas !== null) {
    return path.resolve(cwd, personas);
  }
  if (dir !== null) {
    return path.join(path.dirname(path.resolve(cwd, dir)), "personas");
  }
  return DEFAULT_PERSONAS_DIR;
}

/**
 * The caller recording directory, as an absolute path. A relative path starts from `cwd`.
 * - `callerRecordings` is given: that directory.
 * - Else `recordings` is given: the directory `caller-recordings` beside the recording directory.
 * - Else: `DEFAULT_CALLER_RECORDINGS_DIR`.
 */
export function resolveCallerRecordingsDir(callerRecordings: string | null, recordings: string | null, cwd: string): string {
  if (callerRecordings !== null) {
    return path.resolve(cwd, callerRecordings);
  }
  if (recordings !== null) {
    return path.join(path.dirname(path.resolve(cwd, recordings)), "caller-recordings");
  }
  return DEFAULT_CALLER_RECORDINGS_DIR;
}
