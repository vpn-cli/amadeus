import path from "node:path";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { CallerConfig } from "./caller/config.js";
import type { JudgeConfig } from "./judge/config.js";
import { DEFAULT_JUDGE_RECORDINGS_DIR } from "./judge/judge-suite.js";
import type { EvalLlmProvider } from "./llm-provider.js";
import type { EvalPacing } from "./runner/run-scenario.js";

/**
 * The parts of the eval command line that the run command (cli.ts), the judge command
 * (judge/cli-judge.ts) and the record command (record/cli-record.ts) share. This module imports no
 * command, so there is no import cycle.
 */

/** The environment variable with the API key of a live run (ROADMAP section 5.4: the second Groq key). */
export const DEFAULT_LIVE_KEY_ENV = "GROQ_API_KEY_2";

/** Replaces each occurrence of the key in a text, so that no output line holds the key. */
export function withoutKey(text: string, apiKey: string): string {
  return apiKey === "" ? text : text.split(apiKey).join("[key]");
}

/**
 * The live parts of a record run (`pnpm eval record --live`). The default is `createRecordLive` of
 * record/live.ts. A test gives scripted adapters here, so no test sends a request to a provider.
 */
export interface RecordLive {
  /** Reads the remaining requests of the model today. This sends 1 request to the provider. */
  readRemainingRequests(input: { readonly apiKey: string; readonly model: string }): Promise<number>;
  /** Makes the LLM adapters of one scenario, in the sequence of the models of the session config. */
  createAdapters(input: { readonly apiKey: string; readonly scenarioId: string }): readonly LlmAdapter[];
  readonly pacing: EvalPacing;
  /** Closes the connections of the live run. */
  close?(): Promise<void>;
}

/**
 * The options of the adapter of the summary model for a live run of the summary command
 * (`summary --live`). `apiKey` is "" for the local provider. `baseUrl` is `null` for groq.
 */
export interface SummaryAdapterOptions {
  readonly provider: EvalLlmProvider;
  readonly model: string;
  readonly apiKey: string;
  readonly baseUrl: string | null;
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The directory that a relative path option starts from. */
  readonly cwd: string;
  /** The environment variables. Only a live judge run reads them. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Makes the adapter of the judge model for a live judge run. Default: the live Groq adapter of the
   * judge. A test gives a scripted judge here, so no test sends a request to a provider.
   */
  readonly createJudgeAdapter?: (options: { readonly apiKey: string; readonly config: JudgeConfig }) => LlmAdapter;
  /** The time of a live judge run. Default: the system time. */
  readonly now?: () => Date;
  /** The wait between two judge requests of a live run. Default: a real wait. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** The live parts of a record run. Default: `createRecordLive` of record/live.ts. Only `record --live` uses it. */
  readonly recordLive?: RecordLive;
  /**
   * Makes the adapter of the caller model for one call of a live record run of the simulated caller
   * (`record --caller --live`). Default: `createLiveCallerAdapter` of caller/live-adapter.ts. A test
   * gives a scripted caller here, so no test sends a request to a provider.
   */
  readonly createCallerAdapter?: (options: {
    readonly apiKey: string;
    readonly config: CallerConfig;
    readonly personaId: string;
  }) => LlmAdapter;
  /**
   * Makes the adapter of the judge model for a live judge run with `--judge-provider=local`.
   * Default: `createLocalJudgeAdapter` of judge/live-adapter.ts. A test gives a scripted judge here.
   */
  readonly createLocalJudgeAdapter?: (options: { readonly baseUrl: string; readonly config: JudgeConfig }) => LlmAdapter;
  /**
   * Makes the adapter of the caller model for one call of a live record run with
   * `--caller-provider=local`. Default: `createLocalCallerAdapter` of caller/live-adapter.ts. A test
   * gives a scripted caller here.
   */
  readonly createLocalCallerAdapter?: (options: {
    readonly baseUrl: string;
    readonly config: CallerConfig;
    readonly personaId: string;
  }) => LlmAdapter;
  /**
   * Makes the adapter of the summary model for a live run of the summary command (`summary --live`).
   * Default: `createLiveSummaryAdapter` of summary-quality/live-adapter.ts, loaded only in a live run.
   * A test gives a scripted adapter here, so no test sends a request to a provider.
   */
  readonly createSummaryAdapter?: (options: SummaryAdapterOptions) => LlmAdapter;
}

export const CLI_EXIT_OK = 0;
/** One or more scenario files are not valid. */
export const CLI_EXIT_INVALID_SCENARIOS = 1;
/**
 * The command line is not correct, the judge model is not valid, the key variable of a live run is
 * not set, or LOCAL_LLM_BASE_URL of a live run with the local provider is not set or not valid.
 */
export const CLI_EXIT_USAGE = 2;
/**
 * The gate failed: a regression, a session problem, a baseline that is absent or not valid, or a
 * judge that is not the judge of the baseline.
 */
export const CLI_EXIT_GATE_FAILED = 3;
/** A recording is absent, not valid or out of date. This code has priority over `CLI_EXIT_GATE_FAILED`. */
export const CLI_EXIT_RECORDING_PROBLEM = 4;
/** The request plan of a live judge run needs more requests than remain. The run sent no request. */
export const CLI_EXIT_JUDGE_PLAN_REFUSED = 5;
/** One or more judge requests of a live judge run got no complete response. */
export const CLI_EXIT_JUDGE_INCOMPLETE = 6;
/**
 * A live record run recorded no scenario or call: no scenario or call of the simulated caller fits,
 * the remaining requests are not known, or the caller recording directory has caller recordings of
 * another caller provider.
 */
export const CLI_EXIT_RECORD_REFUSED = 7;
/** One or more selected scenarios or calls of the simulated caller of a live record run got no recording. */
export const CLI_EXIT_RECORD_INCOMPLETE = 8;

export const CLI_USAGE = [
  "Usage: pnpm eval <command> [options]",
  "",
  "Commands:",
  "  list                       Validate all scenario files and print one line for each scenario.",
  "  run                        Run all scenarios with the recorded LLM responses, and compare the",
  "                             result with the baseline. The run replays the judge recordings for",
  "                             the faithfulness score. The run needs no API key.",
  "  judge                      Print the request plan of the faithfulness judge. Without --live,",
  "                             the command sends no request. With --live and --remaining=<n>, it",
  "                             sends the planned judge requests and records the responses. Only a",
  "                             person starts a live run.",
  "  record                     Print the request plan to record the LLM responses of the scenarios",
  "                             with no valid recording. Without --live, the command sends no",
  "                             request. With --live, it reads the remaining requests of the model,",
  "                             records the scenarios that fit, and prints the scenarios that stay",
  "                             for the next day. With --caller, the command does the same for the",
  "                             calls of the simulated caller, and counts the requests of the caller",
  "                             model and of the agent model. Only a person starts a live run.",
  "  summary                    Print the request plan of the summary quality eval, and replay the",
  "                             recorded summary replies with the checks of rules A to E. Without",
  "                             --live, the command sends no request. With --live, it sends 1",
  "                             request for each summary fixture and records the replies. Only a",
  "                             person starts a live run.",
  "",
  "Options:",
  "  --dir=<path>               The scenario directory (default: packages/evals/scenarios).",
  "  --set=<name>               The eval set of the list, run and record commands: conversation",
  "                             (default) or agent-tools. The set gives the default scenario",
  "                             directory, recording directory, baseline file and report file",
  "                             (agent-tools: packages/evals/agent-tools and",
  "                             docs/eval-report-agent-tools.md). A path option has priority.",
  "  --help                     Print this text.",
  "",
  "Options of the run and judge commands:",
  "  --recordings=<path>        The recording directory (default: packages/evals/recordings).",
  "  --judge-recordings=<path>  The judge recording directory (default: the directory",
  "                             judge-recordings beside the recording directory).",
  "  --judge-model=<model>      The judge model (default: openai/gpt-oss-120b). It must not be",
  "                             the primary model under test.",
  "",
  "Options of the run command:",
  "  --baseline=<path>          The baseline file (default: packages/evals/baseline.json).",
  "  --report[=<path>]          Write the Markdown report (default path: docs/eval-report.md).",
  "  --update-baseline          Write the result of this run as the new baseline. Without this",
  "                             option, the command never changes the baseline.",
  "  --judge-provider=<name>    The provider of the judge of the run: groq (default) or local. The",
  "                             run replays only the judge recordings of this provider. With",
  "                             local, the run needs --judge-model. If the provider or the model",
  "                             is not that of the judge of the baseline, the gate fails and",
  "                             compares no faithfulness verdict.",
  "",
  "Options of the simulated caller:",
  "  --personas=<path>          The persona directory of the run and record commands (default:",
  "                             packages/evals/personas). The --dir option does not change it.",
  "  --caller-recordings=<path> The caller recording directory of the run and record commands",
  "                             (default: the directory caller-recordings beside the recording",
  "                             directory).",
  "  --caller-model=<model>     The caller model (default: openai/gpt-oss-20b). It must not be",
  "                             the primary model under test. The gate compares the result of",
  "                             each persona with the baseline key caller.",
  "",
  "Options of the judge command:",
  "  --live                     Send the planned judge requests and record the responses.",
  "  --remaining=<n>            The remaining requests of the judge model today. A live run needs",
  "                             this option: planned + 10% + 1 must not be more than <n>.",
  "  --key-env=<name>           The environment variable with the API key of a live run",
  "                             (default: GROQ_API_KEY_2). No output shows the key.",
  "  --judge-provider=<name>    The provider of the judge model: groq (default) or local. With",
  "                             local, a live run sends the judge requests to the local",
  "                             OpenAI-compatible server of LOCAL_LLM_BASE_URL, with no key. It",
  "                             needs --judge-model, does not need --remaining, and does not",
  "                             wait between 2 requests.",
  "",
  "Options of the record command:",
  "  --recordings=<path>        The recording directory (default: packages/evals/recordings).",
  "  --live                     Read the remaining requests of the model, and record the scenarios",
  "                             that fit. Without this option, the command sends no request.",
  "  --key-env=<name>           The environment variable with the API key of a live run",
  "                             (default: GROQ_API_KEY_2). No output shows the key.",
  "  --caller                   Plan and record the calls of the simulated caller, not the",
  "                             scenarios. The options of the simulated caller also apply.",
  "  --caller-provider=<name>   With --caller: the provider of the caller model, groq (default)",
  "                             or local. With local, a live run sends the caller requests to",
  "                             the local OpenAI-compatible server of LOCAL_LLM_BASE_URL, with no",
  "                             key, and needs --caller-model. The agent model stays on Groq.",
  "",
  "Options of the summary command:",
  "  --fixtures=<path>          The summary fixture directory (default:",
  "                             packages/evals/summary-quality/fixtures).",
  "  --summary-recordings=<path>",
  "                             The summary recording directory (default:",
  "                             packages/evals/summary-quality/recordings).",
  "  --summary-provider=<name>  The provider of the summary model: groq (default) or local. With",
  "                             local, a live run sends the summary requests to the local",
  "                             OpenAI-compatible server of LOCAL_LLM_BASE_URL, with no key. It",
  "                             needs --summary-model and does not wait between 2 requests.",
  "  --summary-model=<model>    The summary model (default: openai/gpt-oss-20b, the model of the",
  "                             call summary of the server). The replay grades only recordings of",
  "                             the selected provider and model.",
  "  --live                     Send one summary request for each fixture, record the replies,",
  "                             and replay them. Without this option, the command sends no request.",
  "  --key-env=<name>           The environment variable with the Groq API key of a live run",
  "                             (default: GROQ_API_KEY_2). No output shows the key.",
  "",
  "Exit codes:",
  "  0  The command passed. For run: the run agrees with the baseline.",
  "  1  One or more scenario files or persona files are not valid.",
  "     For summary: one or more summary fixture files are not valid.",
  "  2  The command line is not correct, the judge model or the caller model is not valid, or",
  "     the key variable of a live run is not set. With the local provider: LOCAL_LLM_BASE_URL",
  "     is not set or is not an http or https URL.",
  "  3  The gate failed: a regression, a session problem, or no valid baseline.",
  "  4  A recording is absent, not valid or out of date. Record the scenario again.",
  "     For summary: a summary recording is not valid, is out of date, or is from another",
  "     provider or model.",
  "  5  For judge: the plan needs more requests than remain. No request was sent.",
  "  6  For judge: one or more judge requests got no complete response.",
  "  7  For record: no scenario or call of the simulated caller fits in the remaining requests,",
  "     or the remaining requests are not known. With --caller: the caller recording directory",
  "     has caller recordings of another caller provider. No scenario or call was recorded.",
  "  8  For record: one or more selected scenarios or calls of the simulated caller got no",
  "     recording.",
  "     For summary: one or more summary requests of a live run got no complete reply.",
].join("\n");

/**
 * The judge recording directory, as an absolute path. A relative path starts from `cwd`.
 * - `judgeRecordings` is given: that directory.
 * - Else `recordings` is given: the directory `judge-recordings` beside the recording directory.
 * - Else: `DEFAULT_JUDGE_RECORDINGS_DIR`.
 */
export function resolveJudgeRecordingsDir(judgeRecordings: string | null, recordings: string | null, cwd: string): string {
  if (judgeRecordings !== null) {
    return path.resolve(cwd, judgeRecordings);
  }
  if (recordings !== null) {
    return path.join(path.dirname(path.resolve(cwd, recordings)), "judge-recordings");
  }
  return DEFAULT_JUDGE_RECORDINGS_DIR;
}
