import path from "node:path";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SUMMARY_MODEL } from "@amadeus/server/src/summary/config.js";
import { SUMMARY_PROMPT_VERSION } from "@amadeus/server/src/summary/prompt.js";
import {
  CLI_EXIT_INVALID_SCENARIOS,
  CLI_EXIT_OK,
  CLI_EXIT_RECORD_INCOMPLETE,
  CLI_EXIT_RECORDING_PROBLEM,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  DEFAULT_LIVE_KEY_ENV,
  type SummaryAdapterOptions,
  withoutKey,
} from "../cli-shared.js";
import { DEFAULT_EVAL_LLM_PROVIDER, type EvalLlmProvider, parseEvalLlmProvider, readLocalLlmBaseUrl } from "../llm-provider.js";
import { DEFAULT_SUMMARY_FIXTURES_DIR, type LoadedSummaryFixture, loadSummaryFixtures, SummaryFixtureLoadError } from "./fixture.js";
import { recordSummaryReplies, SUMMARY_EVAL_TIMEOUT_MS, SUMMARY_REQUEST_DELAY_MS } from "./record.js";
import { DEFAULT_SUMMARY_RECORDINGS_DIR } from "./recording.js";
import { formatSummaryRunText, hasSummaryRecordingProblem, runSummaryQuality } from "./replay.js";

/**
 * The summary command of the eval command line (`pnpm eval summary`). It prints the request plan,
 * then replays the recorded summary replies with the checks of rules A to E. Only with `--live`
 * does it send one summary request for each fixture and record the replies. Only a person starts
 * a live run.
 */

/** The command line of the summary command after a parse. A path option is `null` if the command line does not give it. */
export interface SummaryArgs {
  readonly fixtures: string | null;
  readonly summaryRecordings: string | null;
  /** The summary model (`--summary-model=<model>`). `null`: DEFAULT_SUMMARY_MODEL. */
  readonly summaryModel: string | null;
  readonly summaryProvider: EvalLlmProvider;
  readonly live: boolean;
  /** The environment variable with the Groq API key of a live run. */
  readonly keyEnv: string;
  /** The first problem of the command line. */
  readonly problem: string | null;
}

/** Parses the command line of the summary command. It ignores "--" and the first "summary". It reads no file. */
export function parseSummaryArgs(argv: readonly string[]): SummaryArgs {
  let fixtures: string | null = null;
  let summaryRecordings: string | null = null;
  let summaryModel: string | null = null;
  let summaryProvider: EvalLlmProvider = DEFAULT_EVAL_LLM_PROVIDER;
  let live = false;
  let keyEnv = DEFAULT_LIVE_KEY_ENV;
  let problem: string | null = null;
  let commandSeen = false;

  const fail = (text: string): void => {
    problem ??= text;
  };
  const valueOf = (arg: string, option: string): string => arg.slice(option.length + 1);

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    if (arg === "summary" && !commandSeen) {
      commandSeen = true;
    } else if (arg.startsWith("--fixtures=")) {
      fixtures = valueOf(arg, "--fixtures");
      if (fixtures === "") {
        fail("The --fixtures option needs a path.");
      }
    } else if (arg.startsWith("--summary-recordings=")) {
      summaryRecordings = valueOf(arg, "--summary-recordings");
      if (summaryRecordings === "") {
        fail("The --summary-recordings option needs a path.");
      }
    } else if (arg.startsWith("--summary-model=")) {
      summaryModel = valueOf(arg, "--summary-model");
      if (summaryModel === "") {
        fail("The --summary-model option needs a model.");
      }
    } else if (arg.startsWith("--summary-provider=")) {
      const provider = parseEvalLlmProvider(valueOf(arg, "--summary-provider"));
      if (provider === null) {
        fail("The --summary-provider option needs groq or local.");
      } else {
        summaryProvider = provider;
      }
    } else if (arg === "--live") {
      live = true;
    } else if (arg.startsWith("--key-env=")) {
      keyEnv = valueOf(arg, "--key-env");
      if (keyEnv === "") {
        fail("The --key-env option needs a name.");
      }
    } else if (arg.startsWith("--")) {
      fail(`Unknown option "${arg}".`);
    } else {
      fail(`Unexpected argument "${arg}".`);
    }
  }

  // The local server has no default model, so the local provider needs the model option.
  if (summaryProvider === "local" && (summaryModel === null || summaryModel === "")) {
    fail("The --summary-provider=local option needs the --summary-model=<model> option.");
  }
  return { fixtures, summaryRecordings, summaryModel, summaryProvider, live, keyEnv, problem };
}

/** The request plan of the summary command: exactly 5 lines. */
export function formatSummaryPlan(input: {
  readonly provider: EvalLlmProvider;
  readonly model: string;
  readonly fixtures: number;
}): string {
  return [
    `Summary prompt version: ${SUMMARY_PROMPT_VERSION}`,
    `Summary provider: ${input.provider}`,
    `Summary model: ${input.model}`,
    `Summary fixtures: ${input.fixtures}`,
    `Planned summary requests of a live run: ${input.fixtures}`,
  ].join("\n");
}

function realNow(): Date {
  return new Date();
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The adapter options of a live run, or the problem text. The problem text ends with "No request was sent.". */
async function liveAdapterOptions(
  args: SummaryArgs,
  model: string,
  io: CliIo,
): Promise<{ readonly options: SummaryAdapterOptions; readonly problem: null } | { readonly options: null; readonly problem: string }> {
  const env = io.env ?? process.env;
  if (args.summaryProvider === "local") {
    const url = await readLocalLlmBaseUrl(env);
    if (url.baseUrl === null) {
      return { options: null, problem: url.problem };
    }
    return { options: { provider: "local", model, apiKey: "", baseUrl: url.baseUrl }, problem: null };
  }
  const apiKey = env[args.keyEnv] ?? "";
  if (apiKey === "") {
    return { options: null, problem: `The environment variable ${args.keyEnv} is not set. No request was sent.` };
  }
  return { options: { provider: "groq", model, apiKey, baseUrl: null }, problem: null };
}

/**
 * Runs the summary command and returns the exit code.
 *
 * In this sequence: a problem of the command line gives exit code 2; a fixture folder that is not
 * valid gives exit code 1; the command prints the request plan. Without `--live`, it sends no
 * request. With `--live`, a key variable that is not set (groq) or a LOCAL_LLM_BASE_URL that is not
 * set or not valid (local) gives exit code 2 before the adapter is made. A live run then sends one
 * summary request for each fixture and writes the recordings. In both modes the command then
 * replays the recordings and prints one line for each fixture and the RESULT line (or the not-run
 * line). A live run with one or more problems gives exit code 8. Else a recording that is not valid,
 * out of date or of another provider or model gives exit code 4. A rule failure does not change the
 * exit code. No output line holds the key.
 */
export async function runSummaryCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parseSummaryArgs(argv);
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }

  let fixtures: LoadedSummaryFixture[];
  try {
    fixtures = await loadSummaryFixtures(
      args.fixtures === null ? DEFAULT_SUMMARY_FIXTURES_DIR : path.resolve(io.cwd, args.fixtures),
    );
  } catch (err) {
    if (err instanceof SummaryFixtureLoadError) {
      io.stderr(err.message);
      return CLI_EXIT_INVALID_SCENARIOS;
    }
    throw err;
  }
  const recordingsDir =
    args.summaryRecordings === null ? DEFAULT_SUMMARY_RECORDINGS_DIR : path.resolve(io.cwd, args.summaryRecordings);
  const model = args.summaryModel ?? DEFAULT_SUMMARY_MODEL;

  io.stdout(formatSummaryPlan({ provider: args.summaryProvider, model, fixtures: fixtures.length }));

  let liveProblems = 0;
  if (!args.live) {
    io.stdout("No request was sent. A live run needs the option --live.");
  } else {
    const live = await liveAdapterOptions(args, model, io);
    if (live.options === null) {
      io.stderr(live.problem);
      return CLI_EXIT_USAGE;
    }
    const { apiKey } = live.options;
    let adapter: LlmAdapter;
    try {
      const create = io.createSummaryAdapter ?? (await import("./live-adapter.js")).createLiveSummaryAdapter;
      adapter = create(live.options);
    } catch (err) {
      io.stderr(withoutKey(`${errorText(err)}\nNo request was sent.`, apiKey));
      return CLI_EXIT_USAGE;
    }
    const result = await recordSummaryReplies({
      fixtures,
      adapter,
      provider: live.options.provider,
      model,
      recordingsDir,
      recordedAt: (io.now ?? realNow)().toISOString(),
      // The wait keeps a Groq run below the rate limit. The local server has no such limit.
      delayMs: live.options.provider === "groq" ? SUMMARY_REQUEST_DELAY_MS : 0,
      sleep: io.sleep ?? realSleep,
      timeoutMs: SUMMARY_EVAL_TIMEOUT_MS,
    });
    const lines = [`Summary requests sent: ${result.requestsSent}. Replies recorded: ${result.filesWritten.length}.`];
    for (const file of result.filesWritten) {
      lines.push(`Wrote the summary recording: ${file}`);
    }
    io.stdout(withoutKey(lines.join("\n"), apiKey));
    if (result.problems.length > 0) {
      io.stderr(withoutKey(result.problems.join("\n"), apiKey));
    }
    liveProblems = result.problems.length;
  }

  const run = await runSummaryQuality({ fixtures, recordingsDir, provider: args.summaryProvider, model });
  io.stdout(formatSummaryRunText(run));
  if (liveProblems > 0) {
    return CLI_EXIT_RECORD_INCOMPLETE;
  }
  return hasSummaryRecordingProblem(run) ? CLI_EXIT_RECORDING_PROBLEM : CLI_EXIT_OK;
}
