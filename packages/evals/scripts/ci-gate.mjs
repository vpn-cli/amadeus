// The CI step of the eval gate starts this file. Before the E7 record run, the package has no
// recording and no baseline: then the file prints "eval gate: not run" and gives exit code 0.
// In each other state, it starts the `run` command of the suite in the package folder, as
// run-cli.mjs does, and gives the exit code of that command. Thus a partial state fails: for
// example recordings with no baseline, or a baseline with no recording.
// The file reads no .env file and writes no file. Each import is a node: module, so the file
// runs with no build.
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const NOT_RUN = "eval gate: not run";
const RECORDINGS_OPTION = "--recordings=";
const BASELINE_OPTION = "--baseline=";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
// The rule of src/bin.ts: a relative path option starts from the folder of the caller.
const base = process.env.INIT_CWD ?? process.cwd();
const args = process.argv.slice(2);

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

const recordingsDir = optionPath(RECORDINGS_OPTION, path.join(packageDir, "recordings"));
const baselineFile = optionPath(BASELINE_OPTION, path.join(packageDir, "baseline.json"));
const emptyPathOption = args.some((arg) => arg === RECORDINGS_OPTION || arg === BASELINE_OPTION);

if (!emptyPathOption && holdsNoRecording(recordingsDir) && doesNotExist(baselineFile)) {
  process.stdout.write(`${NOT_RUN}\n`);
  process.stdout.write(`No recording is in ${recordingsDir}, and the baseline ${baselineFile} does not exist.\n`);
  process.exitCode = 0;
} else {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/bin.ts", "run", ...args], {
    cwd: packageDir,
    stdio: "inherit",
    env: { ...process.env, INIT_CWD: base },
  });
  if (result.error !== undefined) {
    process.stderr.write(`${result.error.message}\n`);
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
  }
}
