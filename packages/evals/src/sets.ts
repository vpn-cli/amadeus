import { fileURLToPath } from "node:url";
import { DEFAULT_SCENARIOS_DIR } from "./loader.js";
import { DEFAULT_RECORDINGS_DIR } from "./replay/recording-store.js";
import { DEFAULT_BASELINE_FILE } from "./report/baseline.js";
import { DEFAULT_REPORT_FILE } from "./report/format-report.js";

/**
 * The named eval sets of the command line (`--set=<name>`). Each set has its own scenario
 * directory, recording directory, baseline file and report file. The script
 * scripts/ci-gate.mjs has its own table of the same sets, because it imports only node: modules.
 * A test compares the two tables.
 */
export interface EvalSet {
  readonly name: string;
  readonly scenariosDir: string;
  readonly recordingsDir: string;
  readonly baselineFile: string;
  readonly reportFile: string;
}

/** The conversation set: the default paths of the commands. */
export const CONVERSATION_SET: EvalSet = {
  name: "conversation",
  scenariosDir: DEFAULT_SCENARIOS_DIR,
  recordingsDir: DEFAULT_RECORDINGS_DIR,
  baselineFile: DEFAULT_BASELINE_FILE,
  reportFile: DEFAULT_REPORT_FILE,
};

/** The agent-tools set: its scenarios turn on search_help and cancel_order. */
export const AGENT_TOOLS_SET: EvalSet = {
  name: "agent-tools",
  scenariosDir: fileURLToPath(new URL("../agent-tools/scenarios", import.meta.url)),
  recordingsDir: fileURLToPath(new URL("../agent-tools/recordings", import.meta.url)),
  baselineFile: fileURLToPath(new URL("../agent-tools/baseline.json", import.meta.url)),
  reportFile: fileURLToPath(new URL("../../../docs/eval-report-agent-tools.md", import.meta.url)),
};

/** The sets, in the sequence of the CI gate. */
export const EVAL_SETS: readonly EvalSet[] = [CONVERSATION_SET, AGENT_TOOLS_SET];

/** The set with the name, or `null` if no set has the name. */
export function findEvalSet(name: string): EvalSet | null {
  return EVAL_SETS.find((set) => set.name === name) ?? null;
}

/** The option `--set=<name>` of a command line. */
export interface SetArgs {
  /** The set of the last `--set=<name>` argument. `null`: no such argument, or a problem. */
  readonly set: EvalSet | null;
  /** The first problem of the `--set` arguments. */
  readonly problem: string | null;
  /** The other arguments, in their sequence. */
  readonly rest: readonly string[];
}

const SET_OPTION = "--set=";

/**
 * Takes each `--set=<name>` argument out of the command line. The last value counts. It does not
 * read files. The other arguments go to `rest`, in their sequence.
 */
export function takeSetOption(argv: readonly string[]): SetArgs {
  let set: EvalSet | null = null;
  let problem: string | null = null;
  const rest: string[] = [];
  for (const arg of argv) {
    if (!arg.startsWith(SET_OPTION)) {
      rest.push(arg);
      continue;
    }
    const name = arg.slice(SET_OPTION.length);
    if (name === "") {
      problem ??= "The --set option needs a name.";
      set = null;
      continue;
    }
    set = findEvalSet(name);
    if (set === null) {
      problem ??= `Unknown set "${name}". The sets are: ${EVAL_SETS.map((entry) => entry.name).join(", ")}.`;
    }
  }
  return { set: problem === null ? set : null, problem, rest };
}
