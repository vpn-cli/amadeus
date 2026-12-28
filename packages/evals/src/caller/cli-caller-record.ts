import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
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
import {
  DEFAULT_EVAL_LLM_PROVIDER,
  type EvalLlmProvider,
  parseEvalLlmProvider,
  readLocalLlmBaseUrl,
} from "../llm-provider.js";
import { RECORD_MIN_REQUEST_INTERVAL_MS, RECORD_RATE_LIMIT_MAX_RETRIES } from "../record/request-pacing.js";
import { callerSuite } from "./caller-suite.js";
import { resolveCallerRecordingsDir, resolvePersonasDir } from "./cli-options.js";
import { type CallerConfig, CallerConfigError, resolveCallerConfig } from "./config.js";
import { type LoadedPersona, loadPersonas, PersonaLoadError } from "./persona-loader.js";
import { callerRecordingsOfOtherProvider, type RecordedCallerCall, recordCallerCalls } from "./record-calls.js";
import {
  callerRecordingStateOf,
  formatCallerRecordPlan,
  formatCallerRecordSelection,
  planCallerRecord,
  selectCallerCalls,
} from "./record-plan.js";

/**
 * The record command of the simulated caller: `pnpm eval record --caller`. It prints the request
 * plan of the personas with no valid caller recording, for the caller model and for the agent model
 * under test (ROADMAP section 5.4), and sends no request. Only with `--live` does it read the
 * remaining requests of the 2 models, record the calls that fit, and print the calls that stay for
 * the next day. Only a person starts a live run.
 */

/** The command line of the record command of the simulated caller. A path option is `null` if the command line does not give it. */
export interface CallerRecordArgs {
  readonly dir: string | null;
  readonly recordings: string | null;
  readonly personas: string | null;
  readonly callerRecordings: string | null;
  readonly callerModel: string | null;
  /** The provider of the caller model (`--caller-provider=<name>`). Default: groq. */
  readonly callerProvider: EvalLlmProvider;
  readonly live: boolean;
  /** The environment variable with the API key. */
  readonly keyEnv: string;
  /** The first problem of the command line. */
  readonly problem: string | null;
}

type ValueOption = "dir" | "recordings" | "personas" | "callerRecordings" | "callerModel";

const VALUE_OPTIONS: readonly { readonly name: ValueOption; readonly prefix: string; readonly problem: string }[] = [
  { name: "dir", prefix: "--dir=", problem: "The --dir option needs a path." },
  { name: "recordings", prefix: "--recordings=", problem: "The --recordings option needs a path." },
  { name: "personas", prefix: "--personas=", problem: "The --personas option needs a path." },
  { name: "callerRecordings", prefix: "--caller-recordings=", problem: "The --caller-recordings option needs a path." },
  { name: "callerModel", prefix: "--caller-model=", problem: "The --caller-model option needs a model." },
];

/**
 * Parses the command line of the record command of the simulated caller (the argv of `runCli`). It
 * ignores `--`, `--caller` and the first `record`.
 */
export function parseCallerRecordArgs(argv: readonly string[]): CallerRecordArgs {
  const values: Record<ValueOption, string | null> = {
    dir: null,
    recordings: null,
    personas: null,
    callerRecordings: null,
    callerModel: null,
  };
  let callerProvider: EvalLlmProvider = DEFAULT_EVAL_LLM_PROVIDER;
  let live = false;
  let keyEnv: string = DEFAULT_LIVE_KEY_ENV;
  let command = false;
  let problem: string | null = null;

  const fail = (text: string): void => {
    problem ??= text;
  };

  for (const arg of argv) {
    if (arg === "--" || arg === "--caller") {
      continue;
    }
    const option = VALUE_OPTIONS.find((candidate) => arg.startsWith(candidate.prefix));
    if (option !== undefined) {
      const value = arg.slice(option.prefix.length);
      if (value === "") {
        fail(option.problem);
      }
      values[option.name] = value;
    } else if (arg.startsWith("--caller-provider=")) {
      const provider = parseEvalLlmProvider(arg.slice("--caller-provider=".length));
      if (provider === null) {
        fail("The --caller-provider option needs groq or local.");
      } else {
        callerProvider = provider;
      }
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

  if (callerProvider === "local" && values.callerModel === null) {
    fail("The --caller-provider=local option needs the --caller-model=<model> option.");
  }
  return { ...values, callerProvider, live, keyEnv, problem };
}

function realNow(): Date {
  return new Date();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The agent model under test: the first model of the session config. */
function agentModel(): string {
  const model = DEFAULT_SESSION_CONFIG.llmModels[0]?.model;
  if (model === undefined) {
    throw new Error("The session config has no LLM model.");
  }
  return model;
}

/** The output line of one call of a record run. */
function callOutput(result: RecordedCallerCall): { readonly stream: "stdout" | "stderr"; readonly text: string } {
  switch (result.status) {
    case "recorded":
      return { stream: "stdout", text: `Wrote the caller recording: ${result.recordingFile ?? ""}` };
    case "incomplete":
      return {
        stream: "stderr",
        text: `Persona ${result.id}: no caller recording was written. ${result.problems.join(" ")}`.trimEnd(),
      };
    case "not_started":
      return { stream: "stderr", text: `Persona ${result.id}: the run stopped before this persona.` };
  }
}

/** Reads the remaining requests of one model. Throws if the value is not a whole number of 0 or more. */
async function readRemaining(live: RecordLive, apiKey: string, model: string): Promise<number> {
  const remaining = await live.readRemainingRequests({ apiKey, model });
  if (!Number.isSafeInteger(remaining) || remaining < 0) {
    throw new Error(`The limit read gave ${String(remaining)}. This is not a whole number of 0 or more.`);
  }
  return remaining;
}

/**
 * Runs the record command of the simulated caller and returns the exit code.
 *
 * Without `--live`, it prints the request plan and sends no request: it reads no key and loads no
 * live module. With `--live`, in this sequence: a caller recording of a different caller provider
 * for one or more personas gives exit code 7; a plan with 0 calls sends nothing; a key variable
 * that is not set gives exit code 2; a limit read that fails (of the agent model, then of the
 * caller model), or a selection with no call, gives exit code 7. Only then does it record the
 * selected calls (`recordCallerCalls`). A selected call with no recording gives exit code 8. No
 * output line holds the key.
 *
 * The record run waits `RECORD_MIN_REQUEST_INTERVAL_MS` between the starts of any 2 requests, of
 * the caller model or of the agent model. After an HTTP 429, it prints a line and sends the same
 * request again, a maximum of `RECORD_RATE_LIMIT_MAX_RETRIES` times. The request totals that it
 * prints include each retry.
 *
 * A live run does not overwrite or reuse a caller recording of a different caller provider. The
 * request key holds the model and not the provider, so the plan alone does not find such a file.
 *
 * With `--caller-provider=local`, the caller requests go to the local server of LOCAL_LLM_BASE_URL,
 * with no key. LOCAL_LLM_BASE_URL that is not set or not valid gives exit code 2 before the first
 * request. The run reads no limit of the caller model, because the local server has no daily
 * limit. The agent model stays on Groq, with the key and the limit read as before.
 */
export async function runCallerRecordCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parseCallerRecordArgs(argv);
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }

  const personasDir = resolvePersonasDir(args.personas, io.cwd);
  const callerRecordingsDir = resolveCallerRecordingsDir(args.callerRecordings, args.recordings, io.cwd);

  let config: CallerConfig;
  let loaded: readonly LoadedPersona[];
  let plan: ReturnType<typeof planCallerRecord>;
  try {
    config = resolveCallerConfig(args.callerModel === null ? {} : { model: args.callerModel });
    loaded = await loadPersonas(personasDir);
    const suite = await callerSuite({ personasDir, callerRecordingsDir, config });
    const stateByFile = new Map(suite.calls.map((call) => [call.file, callerRecordingStateOf(call)]));
    plan = planCallerRecord({
      callerModel: config.model,
      agentModel: agentModel(),
      personas: loaded.map(({ file, persona }) => {
        const state = stateByFile.get(file);
        if (state === undefined) {
          throw new Error(`The caller suite has no result for the persona file ${file}.`);
        }
        return { file, persona, state };
      }),
    });
  } catch (err) {
    if (err instanceof CallerConfigError) {
      io.stderr(err.message);
      return CLI_EXIT_USAGE;
    }
    if (err instanceof PersonaLoadError) {
      io.stderr(err.message);
      return CLI_EXIT_INVALID_SCENARIOS;
    }
    throw err;
  }
  io.stdout(formatCallerRecordPlan(plan));
  const local = args.callerProvider === "local";
  if (local) {
    io.stdout("Caller provider: local (LOCAL_LLM_BASE_URL, no key, no daily limit)");
  }

  if (!args.live) {
    io.stdout("No request was sent. A live run needs the options --caller and --live.");
    return CLI_EXIT_OK;
  }
  const otherProviderIds = await callerRecordingsOfOtherProvider(loaded, callerRecordingsDir, args.callerProvider);
  if (otherProviderIds.length > 0) {
    const recordedBy: EvalLlmProvider = local ? "groq" : "local";
    io.stderr(
      `The caller recording directory ${callerRecordingsDir} has caller recordings of the caller provider ${recordedBy} for these personas: ${otherProviderIds.join(", ")}. A record run with the caller provider ${args.callerProvider} does not overwrite or reuse them. Give a separate directory with --caller-recordings=<path>. No request was sent.`,
    );
    return CLI_EXIT_RECORD_REFUSED;
  }
  if (plan.calls.length === 0) {
    io.stdout("No record request is necessary.");
    return CLI_EXIT_OK;
  }
  const apiKey = (io.env ?? process.env)[args.keyEnv];
  if (apiKey === undefined || apiKey === "") {
    io.stderr(`The environment variable ${args.keyEnv} is not set. No request was sent.`);
    return CLI_EXIT_USAGE;
  }

  let localBaseUrl: string | null = null;
  if (local) {
    const url = await readLocalLlmBaseUrl(io.env ?? process.env);
    if (url.baseUrl === null) {
      io.stderr(withoutKey(url.problem, apiKey));
      return CLI_EXIT_USAGE;
    }
    localBaseUrl = url.baseUrl;
  }

  // After this point, each output text goes through withoutKey.
  const stdout = (text: string): void => io.stdout(withoutKey(text, apiKey));
  const stderr = (text: string): void => io.stderr(withoutKey(text, apiKey));

  const live: RecordLive = io.recordLive ?? (await import("../record/live.js")).createRecordLive();
  try {
    /** Reads the remaining requests of one model. `null`: the read failed, and stderr has the reason. */
    const readOrReport = async (model: string): Promise<number | null> => {
      try {
        return await readRemaining(live, apiKey, model);
      } catch (err) {
        stderr(`The remaining requests of ${model} are not known: ${errorText(err)}\nNo call was recorded.`);
        return null;
      }
    };
    const remainingAgent = await readOrReport(plan.agentModel);
    if (remainingAgent === null) {
      return CLI_EXIT_RECORD_REFUSED;
    }
    // The local server has no daily limit: the run reads no limit of the caller model.
    const remainingCaller = local ? null : await readOrReport(plan.callerModel);
    if (!local && remainingCaller === null) {
      return CLI_EXIT_RECORD_REFUSED;
    }
    const selection = selectCallerCalls(plan, { caller: remainingCaller, agent: remainingAgent });
    stdout(formatCallerRecordSelection(selection));
    if (selection.selected.length === 0) {
      stderr("No call fits in the remaining requests. No call was recorded.");
      return CLI_EXIT_RECORD_REFUSED;
    }

    // Only a live run with no scripted caller loads the live caller module.
    const callerFactory = io.createCallerAdapter;
    let createCaller: (personaId: string) => LlmAdapter;
    if (localBaseUrl !== null) {
      const baseUrl = localBaseUrl;
      const localFactory =
        io.createLocalCallerAdapter ?? (await import("./live-adapter.js")).createLocalCallerAdapter;
      createCaller = (personaId) => localFactory({ baseUrl, config, personaId });
    } else if (callerFactory === undefined) {
      const { createLiveCallerAdapter } = await import("./live-adapter.js");
      createCaller = () => createLiveCallerAdapter({ apiKey, config });
    } else {
      createCaller = (personaId) => callerFactory({ apiKey, config, personaId });
    }

    const selectedFiles = new Set(selection.selected.map((call) => call.file));
    const personas = loaded.filter(({ file }) => selectedFiles.has(file));
    const result = await recordCallerCalls({
      personas,
      callerRecordingsDir,
      provider: args.callerProvider,
      createAgentAdapters: (personaId) => live.createAdapters({ apiKey, scenarioId: personaId }),
      createCallerAdapter: createCaller,
      recordedAt: () => (io.now ?? realNow)().toISOString(),
      pacing: live.pacing,
      ...(io.sleep === undefined ? {} : { sleep: io.sleep }),
      minRequestIntervalMs: RECORD_MIN_REQUEST_INTERVAL_MS,
      maxRateLimitRetries: RECORD_RATE_LIMIT_MAX_RETRIES,
      onRateLimitRetry: ({ personaId, model, waitMs, retry }) => {
        stderr(
          `Persona ${personaId}: ${model} gave HTTP 429. The run waits ${waitMs} ms and sends the request again (retry ${retry} of ${RECORD_RATE_LIMIT_MAX_RETRIES}).`,
        );
      },
      onCall: (callResult) => {
        const output = callOutput(callResult);
        if (output.stream === "stdout") {
          stdout(output.text);
        } else {
          stderr(output.text);
        }
      },
    });

    const recorded = result.calls.filter((call) => call.status === "recorded").length;
    stdout(
      `Requests sent: caller model ${result.callerRequests}, agent model ${result.agentRequests}. Calls recorded: ${recorded} of ${personas.length}.`,
    );
    return recorded < personas.length ? CLI_EXIT_RECORD_INCOMPLETE : CLI_EXIT_OK;
  } finally {
    await live.close?.();
  }
}
