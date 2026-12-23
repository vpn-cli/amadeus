import path from "node:path";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { JudgeConfig } from "./judge/config.js";
import { DEFAULT_JUDGE_RECORDINGS_DIR } from "./judge/judge-suite.js";

/**
 * The parts of the eval command line that the run command (cli.ts) and the judge command
 * (judge/cli-judge.ts) share. This module imports neither command, so there is no import cycle.
 */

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
}

export const CLI_EXIT_OK = 0;
/** One or more scenario files are not valid. */
export const CLI_EXIT_INVALID_SCENARIOS = 1;
/** The command line is not correct, the judge model is not valid, or the key variable of a live judge run is not set. */
export const CLI_EXIT_USAGE = 2;
/** The gate failed: a regression, a session problem, a baseline that is absent or not valid. */
export const CLI_EXIT_GATE_FAILED = 3;
/** A recording is absent, not valid or out of date. This code has priority over `CLI_EXIT_GATE_FAILED`. */
export const CLI_EXIT_RECORDING_PROBLEM = 4;
/** The request plan of a live judge run needs more requests than remain. The run sent no request. */
export const CLI_EXIT_JUDGE_PLAN_REFUSED = 5;
/** One or more judge requests of a live judge run got no complete response. */
export const CLI_EXIT_JUDGE_INCOMPLETE = 6;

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
  "",
  "Options:",
  "  --dir=<path>               The scenario directory (default: packages/evals/scenarios).",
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
  "",
  "Options of the judge command:",
  "  --live                     Send the planned judge requests and record the responses.",
  "  --remaining=<n>            The remaining requests of the judge model today. A live run needs",
  "                             this option: planned + 10% + 1 must not be more than <n>.",
  "  --key-env=<name>           The environment variable with the API key of a live run",
  "                             (default: GROQ_API_KEY_2). No output shows the key.",
  "",
  "Exit codes:",
  "  0  The command passed. For run: the run agrees with the baseline.",
  "  1  One or more scenario files are not valid.",
  "  2  The command line is not correct, the judge model is not valid, or the key variable of",
  "     a live run is not set.",
  "  3  The gate failed: a regression, a session problem, or no valid baseline.",
  "  4  A recording is absent, not valid or out of date. Record the scenario again.",
  "  5  For judge: the plan needs more requests than remain. No request was sent.",
  "  6  For judge: one or more judge requests got no complete response.",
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
