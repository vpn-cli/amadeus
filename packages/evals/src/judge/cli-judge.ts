import path from "node:path";
import {
  CLI_EXIT_INVALID_SCENARIOS,
  CLI_EXIT_JUDGE_INCOMPLETE,
  CLI_EXIT_JUDGE_PLAN_REFUSED,
  CLI_EXIT_OK,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  DEFAULT_LIVE_KEY_ENV,
  resolveJudgeRecordingsDir,
  withoutKey,
} from "../cli-shared.js";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import {
  DEFAULT_EVAL_LLM_PROVIDER,
  type EvalLlmProvider,
  parseEvalLlmProvider,
  readLocalLlmBaseUrl,
} from "../llm-provider.js";
import { DEFAULT_SCENARIOS_DIR, ScenarioLoadError } from "../loader.js";
import { DEFAULT_RECORDINGS_DIR } from "../replay/recording-store.js";
import { formatFaithfulnessLine } from "../report/format-report.js";
import { runSuite, scenarioRan } from "../report/run-suite.js";
import { checkRequestBudget } from "./budget.js";
import { type JudgeConfig, JudgeConfigError, resolveJudgeConfig } from "./config.js";
import { type JudgePlan, planJudge, recordJudge } from "./judge-record.js";
import { judgeSuite } from "./judge-suite.js";
import { JUDGE_PROMPT_VERSION } from "./prompt.js";

/**
 * The judge command of the eval command line: `pnpm eval judge`. It prints the request plan of the
 * faithfulness judge and sends no request. Only with `--live` and `--remaining=<n>` does it send the
 * planned judge requests and record the responses. Only a person starts a live run.
 */

/** The environment variable with the API key of a live judge run (ROADMAP section 5.4: the second Groq key). */
export const DEFAULT_JUDGE_KEY_ENV = DEFAULT_LIVE_KEY_ENV;

/** The command line of the judge command. A path option is `null` if the command line does not give it. */
export interface JudgeArgs {
  readonly dir: string | null;
  readonly recordings: string | null;
  readonly judgeRecordings: string | null;
  readonly judgeModel: string | null;
  /** The provider of the judge model (`--judge-provider=<name>`). Default: groq. */
  readonly judgeProvider: EvalLlmProvider;
  readonly live: boolean;
  /** The remaining requests of the judge model today (`--remaining=<n>`). */
  readonly remaining: number | null;
  /** The environment variable with the API key. */
  readonly keyEnv: string;
  /** The first problem of the command line. */
  readonly problem: string | null;
}

const JUDGE_PATH_OPTIONS = [
  ["dir", "--dir="],
  ["recordings", "--recordings="],
  ["judgeRecordings", "--judge-recordings="],
] as const;

/** Parses the command line of the judge command (the argv of `runCli`). It ignores `--` and the first `judge`. */
export function parseJudgeArgs(argv: readonly string[]): JudgeArgs {
  const paths: { dir: string | null; recordings: string | null; judgeRecordings: string | null } = {
    dir: null,
    recordings: null,
    judgeRecordings: null,
  };
  let judgeModel: string | null = null;
  let judgeProvider: EvalLlmProvider = DEFAULT_EVAL_LLM_PROVIDER;
  let live = false;
  let remaining: number | null = null;
  let keyEnv: string = DEFAULT_JUDGE_KEY_ENV;
  let command = false;
  let problem: string | null = null;

  const fail = (text: string): void => {
    problem ??= text;
  };

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    const pathOption = JUDGE_PATH_OPTIONS.find(([, prefix]) => arg.startsWith(prefix));
    if (pathOption !== undefined) {
      const [key, prefix] = pathOption;
      const value = arg.slice(prefix.length);
      if (value === "") {
        fail(`The ${prefix.slice(0, -1)} option needs a path.`);
      }
      paths[key] = value;
    } else if (arg.startsWith("--judge-model=")) {
      judgeModel = arg.slice("--judge-model=".length);
      if (judgeModel === "") {
        fail("The --judge-model option needs a model.");
      }
    } else if (arg.startsWith("--judge-provider=")) {
      const provider = parseEvalLlmProvider(arg.slice("--judge-provider=".length));
      if (provider === null) {
        fail("The --judge-provider option needs groq or local.");
      } else {
        judgeProvider = provider;
      }
    } else if (arg === "--live") {
      live = true;
    } else if (arg.startsWith("--remaining=")) {
      const value = arg.slice("--remaining=".length);
      if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) {
        remaining = Number(value);
      } else {
        fail("The --remaining option needs a whole number that is 0 or more.");
      }
    } else if (arg.startsWith("--key-env=")) {
      keyEnv = arg.slice("--key-env=".length);
      if (keyEnv === "") {
        fail("The --key-env option needs a name.");
      }
    } else if (arg.startsWith("--")) {
      fail(`Unknown option "${arg}".`);
    } else if (arg === "judge" && !command) {
      command = true;
    } else {
      fail(`Unexpected argument "${arg}".`);
    }
  }

  if (remaining !== null && !live) {
    fail("The --remaining option is only for a live run (--live).");
  }
  if (judgeProvider === "local" && judgeModel === null) {
    fail("The --judge-provider=local option needs the --judge-model=<model> option.");
  }
  return { ...paths, judgeModel, judgeProvider, live, remaining, keyEnv, problem };
}

/** The request plan of the judge, in 6 lines. */
export function formatJudgePlan(plan: JudgePlan): string {
  return [
    `Judge model: ${plan.model}`,
    `Judge prompt version: ${JUDGE_PROMPT_VERSION}`,
    `Turns that go to the judge: ${plan.turns}`,
    `Turns with a recorded judge response: ${plan.cached}`,
    `Planned judge requests: ${plan.planned}`,
    `Necessary remaining requests (planned + 10% + 1): ${plan.required}`,
  ].join("\n");
}

function realNow(): Date {
  return new Date();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Runs the judge command and returns the exit code.
 *
 * Without `--live`, it prints the request plan and sends no request. With `--live`, in this
 * sequence: a plan of 0 requests sends nothing; no `--remaining` gives exit code 2; a plan that
 * needs more requests than remain (`checkRequestBudget`) gives exit code 5; a key variable that is
 * not set gives exit code 2. Only then does it make the judge adapter, record the judge responses
 * (`recordJudge`) and print the faithfulness line. A request with no complete response gives exit
 * code 6. No output line holds the key.
 *
 * With `--judge-provider=local`, the judge requests go to the local server of LOCAL_LLM_BASE_URL.
 * A live run then needs no `--remaining` (a given value is still checked), reads no key, and does
 * not wait between 2 requests. LOCAL_LLM_BASE_URL that is not set or not valid gives exit code 2.
 */
export async function runJudgeCommand(argv: readonly string[], io: CliIo): Promise<number> {
  if (argv.includes("--help")) {
    io.stdout(CLI_USAGE);
    return CLI_EXIT_OK;
  }
  const args = parseJudgeArgs(argv);
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }

  let config: JudgeConfig;
  try {
    config = resolveJudgeConfig(args.judgeModel === null ? {} : { model: args.judgeModel });
  } catch (err) {
    if (!(err instanceof JudgeConfigError)) {
      throw err;
    }
    io.stderr(err.message);
    return CLI_EXIT_USAGE;
  }

  const scenariosDir = args.dir === null ? DEFAULT_SCENARIOS_DIR : path.resolve(io.cwd, args.dir);
  const recordingsDir = args.recordings === null ? DEFAULT_RECORDINGS_DIR : path.resolve(io.cwd, args.recordings);
  const judgeRecordingsDir = resolveJudgeRecordingsDir(args.judgeRecordings, args.recordings, io.cwd);

  try {
    const suite = await runSuite({ scenariosDir, recordingsDir });
    const plan = await planJudge(suite, { judgeRecordingsDir, config, provider: args.judgeProvider });
    io.stdout(formatJudgePlan(plan));
    const local = args.judgeProvider === "local";
    if (local) {
      io.stdout("Judge provider: local (LOCAL_LLM_BASE_URL, no key, no daily limit)");
    }
    const notRun = suite.scenarios.filter((scenario) => !scenarioRan(scenario.status)).length;
    if (notRun > 0) {
      io.stdout(`Scenarios that did not run to their end: ${notRun}. Their turns do not go to the judge.`);
    }

    if (!args.live) {
      io.stdout(
        local
          ? "No request was sent. A live run needs the option --live."
          : "No request was sent. A live run needs the options --live and --remaining=<n>.",
      );
      return CLI_EXIT_OK;
    }
    if (plan.planned === 0) {
      io.stdout("No judge request is necessary.");
      return CLI_EXIT_OK;
    }
    // The local server has no daily limit, so a local run does not need --remaining.
    if (args.remaining === null && !local) {
      io.stderr("The --live option needs the --remaining=<n> option.\nNo request was sent.");
      return CLI_EXIT_USAGE;
    }
    if (args.remaining !== null) {
      const budget = checkRequestBudget(plan.planned, args.remaining);
      if (!budget.ok) {
        io.stderr(`${budget.problem ?? ""}\nNo request was sent.`);
        return CLI_EXIT_JUDGE_PLAN_REFUSED;
      }
    }

    // The local provider reads no key. An empty key changes no output line in withoutKey.
    let apiKey = "";
    let adapter: LlmAdapter;
    if (local) {
      const url = await readLocalLlmBaseUrl(io.env ?? process.env);
      if (url.baseUrl === null) {
        io.stderr(url.problem);
        return CLI_EXIT_USAGE;
      }
      const createLocal = io.createLocalJudgeAdapter ?? (await import("./live-adapter.js")).createLocalJudgeAdapter;
      try {
        adapter = createLocal({ baseUrl: url.baseUrl, config });
      } catch (err) {
        io.stderr(`${errorText(err)}\nNo request was sent.`);
        return CLI_EXIT_USAGE;
      }
    } else {
      apiKey = (io.env ?? process.env)[args.keyEnv] ?? "";
      if (apiKey === "") {
        io.stderr(`The environment variable ${args.keyEnv} is not set. No request was sent.`);
        return CLI_EXIT_USAGE;
      }
      const createJudgeAdapter = io.createJudgeAdapter ?? (await import("./live-adapter.js")).createLiveJudgeAdapter;
      adapter = createJudgeAdapter({ apiKey, config });
    }
    const result = await recordJudge(suite, {
      adapter,
      recordedAt: (io.now ?? realNow)().toISOString(),
      judgeRecordingsDir,
      config,
      provider: args.judgeProvider,
      // The wait keeps a Groq run below the rate limit. The local server has no such limit.
      ...(local ? { delayMs: 0 } : {}),
      ...(io.sleep === undefined ? {} : { sleep: io.sleep }),
    });
    const lines = [`Judge requests sent: ${result.requestsSent}. Responses recorded: ${result.responsesRecorded}.`];
    for (const file of result.filesWritten) {
      lines.push(`Wrote the judge recording: ${file}`);
    }
    lines.push(formatFaithfulnessLine(await judgeSuite(suite, { judgeRecordingsDir, config, provider: args.judgeProvider })));
    io.stdout(withoutKey(lines.join("\n"), apiKey));
    if (result.problems.length > 0) {
      io.stderr(withoutKey(result.problems.join("\n"), apiKey));
      return CLI_EXIT_JUDGE_INCOMPLETE;
    }
    return CLI_EXIT_OK;
  } catch (err) {
    if (err instanceof ScenarioLoadError) {
      io.stderr(err.message);
      return CLI_EXIT_INVALID_SCENARIOS;
    }
    throw err;
  }
}
