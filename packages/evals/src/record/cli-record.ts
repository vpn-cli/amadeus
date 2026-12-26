import path from "node:path";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import {
  CLI_EXIT_INVALID_SCENARIOS,
  CLI_EXIT_OK,
  CLI_EXIT_RECORD_INCOMPLETE,
  CLI_EXIT_RECORD_REFUSED,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  DEFAULT_LIVE_KEY_ENV,
  type RecordLive,
  withoutKey,
} from "../cli-shared.js";
import { runCallerRecordCommand } from "../caller/cli-caller-record.js";
import { type LoadedScenario, loadScenarios, ScenarioLoadError } from "../loader.js";
import { runSuite, type ScenarioStatus } from "../report/run-suite.js";
import { CONVERSATION_SET, takeSetOption } from "../sets.js";
import { formatRecordPlan, formatRecordSelection, planRecord, selectRecordScenarios } from "./plan.js";
import { type RecordedScenario, recordSuite } from "./record-suite.js";
import { RECORD_MIN_REQUEST_INTERVAL_MS, RECORD_RATE_LIMIT_MAX_RETRIES } from "./request-pacing.js";

/**
 * The record command of the eval command line: `pnpm eval record`. It prints the request plan of
 * the scenarios with no valid recording, and sends no request. Only with `--live` does it read the
 * remaining requests of the model, record the scenarios that fit (ROADMAP section 5.4), and print
 * the scenarios that stay for the next day. Only a person starts a live run.
 *
 * The option `--set=<name>` gives the default scenario directory and recording directory of a
 * named set (sets.ts). The record command of the simulated caller (`--caller`) does not take it.
 */

/** The command line of the record command. A path option is `null` if the command line does not give it. */
export interface RecordArgs {
  readonly dir: string | null;
  readonly recordings: string | null;
  readonly live: boolean;
  /** The environment variable with the API key. */
  readonly keyEnv: string;
  /** The first problem of the command line. */
  readonly problem: string | null;
}

const RECORD_PATH_OPTIONS = [
  ["dir", "--dir="],
  ["recordings", "--recordings="],
] as const;

/** Parses the command line of the record command (the argv of `runCli`). It ignores `--` and the first `record`. */
export function parseRecordArgs(argv: readonly string[]): RecordArgs {
  const paths: { dir: string | null; recordings: string | null } = { dir: null, recordings: null };
  let live = false;
  let keyEnv: string = DEFAULT_LIVE_KEY_ENV;
  let command = false;
  let problem: string | null = null;

  const fail = (text: string): void => {
    problem ??= text;
  };

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    const pathOption = RECORD_PATH_OPTIONS.find(([, prefix]) => arg.startsWith(prefix));
    if (pathOption !== undefined) {
      const [key, prefix] = pathOption;
      const value = arg.slice(prefix.length);
      if (value === "") {
        fail(`The ${prefix.slice(0, -1)} option needs a path.`);
      }
      paths[key] = value;
    } else if (arg === "--live") {
      live = true;
    } else if (arg.startsWith("--key-env=")) {
      keyEnv = arg.slice("--key-env=".length);
      if (keyEnv === "") {
        fail("The --key-env option needs a name.");
      }
    } else if (arg.startsWith("--")) {
      fail(`Unknown option "${arg}".`);
    } else if (arg === "record" && !command) {
      command = true;
    } else {
      fail(`Unexpected argument "${arg}".`);
    }
  }

  return { ...paths, live, keyEnv, problem };
}

function realNow(): Date {
  return new Date();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The model of a record run: the first model of the session config. */
function recordModel(): string {
  const model = DEFAULT_SESSION_CONFIG.llmModels[0]?.model;
  if (model === undefined) {
    throw new Error("The session config has no LLM model.");
  }
  return model;
}

/** The output lines of one scenario of a record run. */
function scenarioOutput(result: RecordedScenario): { readonly stream: "stdout" | "stderr"; readonly text: string } {
  switch (result.status) {
    case "recorded":
      return { stream: "stdout", text: `Wrote the recording: ${result.recordingFile ?? ""}` };
    case "incomplete":
      return {
        stream: "stderr",
        text: `Scenario ${result.id}: no recording was written. ${result.problems.join(" ")}`.trimEnd(),
      };
    case "not_started":
      return { stream: "stderr", text: `Scenario ${result.id}: the run stopped before this scenario.` };
  }
}

/**
 * Runs the record command and returns the exit code.
 *
 * Without `--live`, it prints the request plan and sends no request: it reads no key and loads no
 * live module. With `--live`, in this sequence: a plan of 0 requests sends nothing; a key variable
 * that is not set gives exit code 2; a limit read that fails, or a selection with no scenario, gives
 * exit code 7. Only then does it record the selected scenarios (`recordSuite`). A selected scenario
 * with no recording gives exit code 8. No output line holds the key.
 */
export async function runRecordCommand(argv: readonly string[], io: CliIo): Promise<number> {
  if (argv.includes("--help")) {
    io.stdout(CLI_USAGE);
    return CLI_EXIT_OK;
  }
  // The option --caller gives the command to the record command of the simulated caller.
  if (argv.includes("--caller")) {
    return runCallerRecordCommand(argv, io);
  }
  const setArgs = takeSetOption(argv);
  if (setArgs.problem !== null) {
    io.stderr(`${setArgs.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }
  const set = setArgs.set ?? CONVERSATION_SET;
  const args = parseRecordArgs(setArgs.rest);
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }

  const scenariosDir = args.dir === null ? set.scenariosDir : path.resolve(io.cwd, args.dir);
  const recordingsDir = args.recordings === null ? set.recordingsDir : path.resolve(io.cwd, args.recordings);

  let loaded: readonly LoadedScenario[];
  let statusByFile: Map<string, ScenarioStatus>;
  try {
    loaded = await loadScenarios(scenariosDir);
    const suite = await runSuite({ scenariosDir, recordingsDir });
    statusByFile = new Map(suite.scenarios.map((scenario) => [scenario.file, scenario.status]));
  } catch (err) {
    if (err instanceof ScenarioLoadError) {
      io.stderr(err.message);
      return CLI_EXIT_INVALID_SCENARIOS;
    }
    throw err;
  }

  const model = recordModel();
  const plan = planRecord({
    model,
    scenarios: loaded.map(({ file, scenario }) => {
      const status = statusByFile.get(file);
      if (status === undefined) {
        throw new Error(`The suite run has no status for the scenario file ${file}.`);
      }
      return { file, scenario, status };
    }),
  });
  io.stdout(formatRecordPlan(plan));

  if (!args.live) {
    io.stdout("No request was sent. A live run needs the option --live.");
    return CLI_EXIT_OK;
  }
  const modelPlan = plan.models[0];
  if (modelPlan === undefined || modelPlan.plannedRequests === 0) {
    io.stdout("No record request is necessary.");
    return CLI_EXIT_OK;
  }
  const apiKey = (io.env ?? process.env)[args.keyEnv];
  if (apiKey === undefined || apiKey === "") {
    io.stderr(`The environment variable ${args.keyEnv} is not set. No request was sent.`);
    return CLI_EXIT_USAGE;
  }

  // After this point, each output text goes through withoutKey.
  const stdout = (text: string): void => io.stdout(withoutKey(text, apiKey));
  const stderr = (text: string): void => io.stderr(withoutKey(text, apiKey));

  const live: RecordLive = io.recordLive ?? (await import("./live.js")).createRecordLive();
  try {
    let remaining: number;
    try {
      remaining = await live.readRemainingRequests({ apiKey, model });
      if (!Number.isSafeInteger(remaining) || remaining < 0) {
        throw new Error(`The limit read gave ${String(remaining)}. This is not a whole number of 0 or more.`);
      }
    } catch (err) {
      stderr(`The remaining requests of ${model} are not known: ${errorText(err)}\nNo scenario was recorded.`);
      return CLI_EXIT_RECORD_REFUSED;
    }

    const selection = selectRecordScenarios(modelPlan, remaining);
    stdout(formatRecordSelection(selection));
    if (selection.selected.length === 0) {
      stderr("No scenario fits in the remaining requests. No scenario was recorded.");
      return CLI_EXIT_RECORD_REFUSED;
    }

    const selectedFiles = new Set(selection.selected.map((scenario) => scenario.file));
    const scenarios = loaded.filter(({ file }) => selectedFiles.has(file));
    const result = await recordSuite({
      scenarios,
      recordingsDir,
      createAdapters: (scenarioId) => live.createAdapters({ apiKey, scenarioId }),
      recordedAt: () => (io.now ?? realNow)().toISOString(),
      pacing: live.pacing,
      ...(io.sleep === undefined ? {} : { sleep: io.sleep }),
      minRequestIntervalMs: RECORD_MIN_REQUEST_INTERVAL_MS,
      maxRateLimitRetries: RECORD_RATE_LIMIT_MAX_RETRIES,
      onRateLimitRetry: ({ scenarioId, waitMs, retry }) => {
        stderr(
          `Scenario ${scenarioId}: ${model} gave HTTP 429. The run waits ${waitMs} ms and sends the request again (retry ${retry} of ${RECORD_RATE_LIMIT_MAX_RETRIES}).`,
        );
      },
      onScenario: (scenarioResult) => {
        const output = scenarioOutput(scenarioResult);
        if (output.stream === "stdout") {
          stdout(output.text);
        } else {
          stderr(output.text);
        }
      },
    });

    const recorded = result.scenarios.filter((scenario) => scenario.status === "recorded").length;
    stdout(
      `Record requests sent to ${model}: ${result.requests}. Scenarios recorded: ${recorded} of ${scenarios.length}.`,
    );
    return recorded < scenarios.length ? CLI_EXIT_RECORD_INCOMPLETE : CLI_EXIT_OK;
  } finally {
    await live.close?.();
  }
}
