// The CI step of the eval gate starts this file. It examines the gate of each eval set, in the
// sequence conversation, agent-tools. A set with no recording and no baseline prints a not-run
// line ("eval gate: not run" for conversation, "eval gate (agent-tools): not run" for agent-tools)
// and a line with its 2 paths. For each other state of a set, the file starts the `run` command of
// the suite in the package folder, as run-cli.mjs does, with --set=<name> for a set other than
// conversation. Thus a partial state fails: for example recordings with no baseline, or a baseline
// with no recording. The exit code is the first exit code that is not 0, and each set is examined.
//
// With a path option (--dir=, --recordings=, --baseline=) or --set=<name>, the file examines one
// gate only: the set of --set (default: conversation), with each path option in place of the path
// of the set. It gives all arguments to the run command.
//
// The table SETS is the same as EVAL_SETS of src/sets.ts. This file cannot import sets.ts, so a
// test compares the 2 tables. The file reads no .env file and writes no file. Each import is a
// node: module, so the file runs with no build.
import { spawnSync } from "node:child_process";
import { readdirSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const RECORDINGS_OPTION = "--recordings=";
const BASELINE_OPTION = "--baseline=";
const SET_OPTION = "--set=";
const ONE_GATE_OPTIONS = ["--dir=", RECORDINGS_OPTION, BASELINE_OPTION, SET_OPTION];

/** The eval sets: the name, the label of the not-run line, and the paths relative to the package folder. */
const SETS = [
  { name: "conversation", label: "eval gate", recordings: "recordings", baseline: "baseline.json" },
  {
    name: "agent-tools",
    label: "eval gate (agent-tools)",
    recordings: path.join("agent-tools", "recordings"),
    baseline: path.join("agent-tools", "baseline.json"),
  },
];

const packageDir = fileURLToPath(new URL("..", import.meta.url));
// The rule of src/bin.ts: a relative path option starts from the folder of the caller.
const base = process.env.INIT_CWD ?? process.cwd();
const args = process.argv.slice(2);

/** Writes the text at once, so that it stays in sequence with the output of a child process. */
function write(fd, text) {
  writeSync(fd, text);
}

/** The value of the last argument with the prefix, or undefined if no argument has the prefix. */
function lastValue(prefix) {
  let value;
  for (const arg of args) {
    if (arg.startsWith(prefix)) value = arg.slice(prefix.length);
  }
  return value;
}

/** The path of an option: the default path, or the last value resolved from the base folder. */
function optionPath(prefix, defaultPath) {
  const value = lastValue(prefix);
  return value === undefined ? defaultPath : path.resolve(base, value);
}

/**
 * True only if the folder does not exist or holds no regular `.json` file at any depth.
 * Each error of a read other than ENOENT gives false, so that the run command starts and reports it.
 */
function holdsNoRecording(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return error?.code === "ENOENT";
  }
  return entries.every((entry) => {
    if (entry.isFile()) return !entry.name.endsWith(".json");
    return !entry.isDirectory() || holdsNoRecording(path.join(dir, entry.name));
  });
}

/** True only if nothing exists at the path. Each error other than ENOENT gives false. */
function doesNotExist(file) {
  try {
    return statSync(file, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/**
 * Examines the gate of one set and returns its exit code. With no recording and no baseline, it
 * prints the not-run lines and gives 0. Else it starts the run command with `runArgs`.
 * An empty path option always starts the run command, which reports the problem.
 */
function examineGate(set, recordingsDir, baselineFile, runArgs) {
  const emptyPathOption = args.some((arg) => arg === RECORDINGS_OPTION || arg === BASELINE_OPTION);
  if (!emptyPathOption && holdsNoRecording(recordingsDir) && doesNotExist(baselineFile)) {
    write(1, `${set.label}: not run\n`);
    write(1, `No recording is in ${recordingsDir}, and the baseline ${baselineFile} does not exist.\n`);
    return 0;
  }
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/bin.ts", "run", ...runArgs], {
    cwd: packageDir,
    stdio: "inherit",
    env: { ...process.env, INIT_CWD: base },
  });
  if (result.error !== undefined) {
    write(2, `${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

const conversation = SETS[0];
let exitCode = 0;
if (args.some((arg) => ONE_GATE_OPTIONS.some((prefix) => arg.startsWith(prefix)))) {
  // One gate. An unknown or empty set name keeps the paths of conversation; the run command reports it.
  const setName = lastValue(SET_OPTION);
  const set = SETS.find((entry) => entry.name === setName) ?? conversation;
  exitCode = examineGate(
    set,
    optionPath(RECORDINGS_OPTION, path.join(packageDir, set.recordings)),
    optionPath(BASELINE_OPTION, path.join(packageDir, set.baseline)),
    args,
  );
} else {
  for (const set of SETS) {
    const runArgs = set === conversation ? args : [`${SET_OPTION}${set.name}`, ...args];
    const code = examineGate(set, path.join(packageDir, set.recordings), path.join(packageDir, set.baseline), runArgs);
    if (exitCode === 0) exitCode = code;
  }
}
process.exitCode = exitCode;
