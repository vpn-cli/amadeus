import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmAdapter, LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLI_EXIT_GATE_FAILED,
  CLI_EXIT_INVALID_SCENARIOS,
  CLI_EXIT_JUDGE_INCOMPLETE,
  CLI_EXIT_JUDGE_PLAN_REFUSED,
  CLI_EXIT_OK,
  CLI_EXIT_RECORDING_PROBLEM,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  resolveJudgeRecordingsDir,
  runCli,
} from "../cli.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "../report/testing.js";
import { DEFAULT_JUDGE_KEY_ENV, formatJudgePlan, parseJudgeArgs } from "./cli-judge.js";
import type { JudgeConfig } from "./config.js";
import { DEFAULT_JUDGE_RECORDINGS_DIR } from "./judge-suite.js";
import { judgeOutput, scriptedJudge } from "./testing.js";

const NOW = "2026-12-24T10:00:00.000Z";
const TIMEOUT_MS = 60_000;
const NO_REQUEST = "No request was sent. A live run needs the options --live and --remaining=<n>.";
const FAITHFUL_3_OF_3 = "Faithfulness: 3 of 3 (100.0%) judged turns are faithful. Not judged: 0.";

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

type AdapterOptions = { readonly apiKey: string; readonly config: JudgeConfig };

/** A judge adapter factory that keeps its calls and the number of requests of its adapters. */
interface Factory {
  readonly calls: AdapterOptions[];
  readonly requests: () => number;
  readonly create: NonNullable<CliIo["createJudgeAdapter"]>;
}

function factoryOf(make: () => LlmAdapter): Factory {
  const calls: AdapterOptions[] = [];
  let requests = 0;
  return {
    calls,
    requests: () => requests,
    create: (options) => {
      calls.push(options);
      const adapter = make();
      return {
        name: adapter.name,
        model: adapter.model,
        stream: (...args: Parameters<LlmAdapter["stream"]>) => {
          requests += 1;
          return adapter.stream(...args);
        },
      };
    },
  };
}

function faithfulJudge(): Factory {
  return factoryOf(() => scriptedJudge(() => judgeOutput("faithful", "It agrees.")));
}

/** A judge adapter that gives an error for the request with the index `failAt`. */
function failingJudge(failAt: number): LlmAdapter {
  let count = 0;
  return {
    name: "test-judge",
    model: "openai/gpt-oss-120b",
    stream() {
      const index = count;
      count += 1;
      return (async function* (): AsyncGenerator<LlmStreamEvent> {
        if (index === failAt) {
          throw new Error("429 rate limit");
        }
        yield { type: "token", text: judgeOutput("faithful", "It agrees.") };
        yield { type: "done", finishReason: "stop" };
      })();
    },
  };
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function jsonFilesBelow(dir: string): Promise<string[]> {
  if (!(await exists(dir))) {
    return [];
  }
  const entries = await readdir(dir, { recursive: true });
  return entries.map(String).filter((entry) => entry.endsWith(".json"));
}

describe("the usage text and the exit codes", () => {
  it("has the 7 exit codes 0, 1, 2, 3, 4, 5, 6", () => {
    expect([
      CLI_EXIT_OK,
      CLI_EXIT_INVALID_SCENARIOS,
      CLI_EXIT_USAGE,
      CLI_EXIT_GATE_FAILED,
      CLI_EXIT_RECORDING_PROBLEM,
      CLI_EXIT_JUDGE_PLAN_REFUSED,
      CLI_EXIT_JUDGE_INCOMPLETE,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("names the judge command, its options and one line for each of the exit codes 5 and 6", () => {
    expect(CLI_USAGE).toMatch(/^\s+judge\s/m);
    for (const option of ["--live", "--remaining=<n>", "--judge-model=<model>", "--judge-recordings=<path>", "--key-env=<name>"]) {
      expect(CLI_USAGE).toContain(option);
    }
    expect(CLI_USAGE.split("\n").filter((line) => /^\s+5\s/.test(line))).toHaveLength(1);
    expect(CLI_USAGE.split("\n").filter((line) => /^\s+6\s/.test(line))).toHaveLength(1);
  });

  it("prints the usage text with exit code 0 for judge --help", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["judge", "--help"], {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      cwd: tmpdir(),
    });

    expect(code).toBe(CLI_EXIT_OK);
    expect(stdout).toEqual([CLI_USAGE]);
    expect(stderr).toEqual([]);
  });
});

describe("parseJudgeArgs and formatJudgePlan", () => {
  it("gives the defaults when the command line gives no option", () => {
    expect(parseJudgeArgs(["--", "judge"])).toEqual({
      dir: null,
      recordings: null,
      judgeRecordings: null,
      judgeModel: null,
      judgeProvider: "groq",
      live: false,
      remaining: null,
      keyEnv: DEFAULT_JUDGE_KEY_ENV,
      problem: null,
    });
    expect(DEFAULT_JUDGE_KEY_ENV).toBe("GROQ_API_KEY_2");
  });

  it("reads each option", () => {
    expect(
      parseJudgeArgs([
        "judge",
        "--dir=set",
        "--recordings=rec",
        "--judge-recordings=jr",
        "--judge-model=openai/gpt-oss-20b",
        "--live",
        "--remaining=0",
        "--key-env=MY_KEY",
      ]),
    ).toEqual({
      dir: "set",
      recordings: "rec",
      judgeRecordings: "jr",
      judgeModel: "openai/gpt-oss-20b",
      judgeProvider: "groq",
      live: true,
      remaining: 0,
      keyEnv: "MY_KEY",
      problem: null,
    });
  });

  it.each([
    [["judge", "--tag=x"], 'Unknown option "--tag=x".'],
    [["judge", "extra"], 'Unexpected argument "extra".'],
    [["judge", "--dir="], "The --dir option needs a path."],
    [["judge", "--recordings="], "The --recordings option needs a path."],
    [["judge", "--judge-recordings="], "The --judge-recordings option needs a path."],
    [["judge", "--judge-model="], "The --judge-model option needs a model."],
    [["judge", "--key-env="], "The --key-env option needs a name."],
    [["judge", "--live", "--remaining=-1"], "The --remaining option needs a whole number that is 0 or more."],
    [["judge", "--live", "--remaining=2.5"], "The --remaining option needs a whole number that is 0 or more."],
    [["judge", "--live", "--remaining="], "The --remaining option needs a whole number that is 0 or more."],
    [["judge", "--remaining=5"], "The --remaining option is only for a live run (--live)."],
  ])("gives a problem for %j", (argv, problem) => {
    expect(parseJudgeArgs(argv).problem).toBe(problem);
  });

  it("gives the 6 lines of the plan", () => {
    expect(formatJudgePlan({ model: "m/x", turns: 4, cached: 1, planned: 3, required: 5 }).split("\n")).toEqual([
      "Judge model: m/x",
      "Judge prompt version: faithfulness-v1",
      "Turns that go to the judge: 4",
      "Turns with a recorded judge response: 1",
      "Planned judge requests: 3",
      "Necessary remaining requests (planned + 10% + 1): 5",
    ]);
  });

  it("finds the judge recording directory from the options", () => {
    const cwd = path.resolve("/work");
    expect(resolveJudgeRecordingsDir(null, null, cwd)).toBe(DEFAULT_JUDGE_RECORDINGS_DIR);
    expect(resolveJudgeRecordingsDir(null, "data/rec", cwd)).toBe(path.join(cwd, "data", "judge-recordings"));
    expect(resolveJudgeRecordingsDir("jr", "data/rec", cwd)).toBe(path.join(cwd, "jr"));
  });
});

describe("runCli judge and runCli run with the judge", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let judgeDir: string;
  let baselineFile: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-cli-judge-"));
    scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    recordingsDir = path.join(dir, "recordings");
    judgeDir = path.join(dir, "judge-recordings");
    baselineFile = path.join(dir, "baseline.json");
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function cli(argv: readonly string[], extra: Partial<Omit<CliIo, "stdout" | "stderr" | "cwd">> = {}): Promise<CliRun> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      cwd: dir,
      env: {},
      now: () => new Date(NOW),
      sleep: async () => {},
      ...extra,
    };
    const code = await runCli(argv, io);
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  const paths = (): string[] => [`--dir=${scenariosDir}`, `--recordings=${recordingsDir}`];
  const withKey = (factory: Factory, env: Record<string, string> = { GROQ_API_KEY_2: "test-key" }) => ({
    createJudgeAdapter: factory.create,
    env,
  });

  it(
    "prints the plan and sends no request without --live",
    async () => {
      const factory = faithfulJudge();

      const result = await cli(["judge", ...paths()], withKey(factory));

      expect(result.code).toBe(CLI_EXIT_OK);
      const lines = result.stdout.split("\n");
      expect(lines).toContain("Judge model: openai/gpt-oss-120b");
      expect(lines).toContain("Turns that go to the judge: 3");
      expect(lines).toContain("Turns with a recorded judge response: 0");
      expect(lines).toContain("Planned judge requests: 3");
      expect(lines).toContain("Necessary remaining requests (planned + 10% + 1): 5");
      expect(lines).toContain(NO_REQUEST);
      expect(result.stderr).toBe("");
      expect(factory.calls).toHaveLength(0);
      expect(factory.requests()).toBe(0);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "returns 2 if --live has no --remaining",
    async () => {
      const factory = faithfulJudge();

      const result = await cli(["judge", ...paths(), "--live"], withKey(factory));

      expect(result.code).toBe(CLI_EXIT_USAGE);
      expect(result.stderr.startsWith("The --live option needs the --remaining=<n> option.")).toBe(true);
      expect(factory.calls).toHaveLength(0);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "returns 5 and sends no request if the plan is more than the remaining requests",
    async () => {
      const factory = faithfulJudge();

      const result = await cli(["judge", ...paths(), "--live", "--remaining=4"], withKey(factory));

      expect(result.code).toBe(CLI_EXIT_JUDGE_PLAN_REFUSED);
      expect(result.stderr).toContain("The plan needs 5 remaining requests (planned 3 + 10% + 1), but only 4 remain.");
      expect(result.stderr).toContain("No request was sent.");
      expect(factory.calls).toHaveLength(0);
      expect(factory.requests()).toBe(0);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "returns 2 and names the variable if the key variable is not set",
    async () => {
      const factory = faithfulJudge();

      for (const env of [{}, { GROQ_API_KEY_2: "" }]) {
        const result = await cli(["judge", ...paths(), "--live", "--remaining=5"], withKey(factory, env));

        expect(result.code).toBe(CLI_EXIT_USAGE);
        expect(result.stderr).toContain("The environment variable GROQ_API_KEY_2 is not set. No request was sent.");
      }
      expect(factory.calls).toHaveLength(0);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "records the judge responses with --live, and the run command then shows the score",
    async () => {
      const factory = faithfulJudge();

      const live = await cli(["judge", ...paths(), "--live", "--remaining=5"], withKey(factory));

      expect(live.code).toBe(CLI_EXIT_OK);
      expect(live.stdout).toContain("Judge requests sent: 3. Responses recorded: 3.");
      expect(live.stdout).toContain(FAITHFUL_3_OF_3);
      expect(live.stdout.split("\n").filter((line) => line.startsWith("Wrote the judge recording: "))).toHaveLength(2);
      expect(live.stderr).toBe("");
      expect(factory.calls).toHaveLength(1);
      expect(factory.calls[0]?.apiKey).toBe("test-key");
      expect(factory.calls[0]?.config.model).toBe("openai/gpt-oss-120b");
      expect(factory.requests()).toBe(3);
      expect(await jsonFilesBelow(judgeDir)).toHaveLength(2);

      const run = await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--update-baseline", "--report=report.md"]);

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(run.stdout.split("\n")).toContain(FAITHFUL_3_OF_3);
      const report = await readFile(path.join(dir, "report.md"), "utf8");
      expect(report).toContain("| Faithful turns | 3 of 3 (100.0%) |");
      expect(report).toContain("| Turns that were not judged | 0 |");
      expect(await readFile(baselineFile, "utf8")).toContain('"faithfulness": "faithful",');
    },
    TIMEOUT_MS,
  );

  it(
    "sends no request with --live if each turn has a recorded response",
    async () => {
      const first = faithfulJudge();
      expect((await cli(["judge", ...paths(), "--live", "--remaining=5"], withKey(first))).code).toBe(CLI_EXIT_OK);

      const second = faithfulJudge();
      const result = await cli(["judge", ...paths(), "--live"], { createJudgeAdapter: second.create, env: {} });

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(result.stdout.split("\n")).toContain("Planned judge requests: 0");
      expect(result.stdout.split("\n")).toContain("Turns with a recorded judge response: 3");
      expect(result.stdout).toContain("No judge request is necessary.");
      expect(second.calls).toHaveLength(0);
    },
    TIMEOUT_MS,
  );

  it(
    "returns 6 if a judge request has no complete response",
    async () => {
      const factory = factoryOf(() => failingJudge(1));

      const result = await cli(["judge", ...paths(), "--live", "--remaining=5"], withKey(factory));

      expect(result.code).toBe(CLI_EXIT_JUDGE_INCOMPLETE);
      expect(result.stdout).toContain("Judge requests sent: 2. Responses recorded: 1.");
      expect(result.stderr).toMatch(/^Scenario .+, turn \d+: /);
      expect(await jsonFilesBelow(judgeDir)).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    "does not print the key",
    async () => {
      // The error of the adapter holds the key, so the test also proves that the command removes it.
      const key = "test-key";
      const factory = factoryOf(() => ({
        ...failingJudge(1),
        stream() {
          return (async function* (): AsyncGenerator<LlmStreamEvent> {
            yield* [];
            throw new Error(`401 bad key ${key}`);
          })();
        },
      }));

      for (const make of [faithfulJudge(), factory]) {
        await rm(judgeDir, { recursive: true, force: true });
        const result = await cli(["judge", ...paths(), "--live", "--remaining=5"], withKey(make, { GROQ_API_KEY_2: key }));

        expect(make.calls[0]?.apiKey).toBe(key);
        expect(result.stdout).not.toContain(key);
        expect(result.stderr).not.toContain(key);
      }
    },
    TIMEOUT_MS,
  );

  it(
    "uses the key variable of --key-env",
    async () => {
      const factory = faithfulJudge();

      const missing = await cli(["judge", ...paths(), "--live", "--remaining=5", "--key-env=MY_JUDGE_KEY"], withKey(factory));
      expect(missing.code).toBe(CLI_EXIT_USAGE);
      expect(missing.stderr).toContain("The environment variable MY_JUDGE_KEY is not set. No request was sent.");

      const result = await cli(
        ["judge", ...paths(), "--live", "--remaining=5", "--key-env=MY_JUDGE_KEY"],
        withKey(factory, { MY_JUDGE_KEY: "my-value" }),
      );
      expect(result.code).toBe(CLI_EXIT_OK);
      expect(factory.calls).toHaveLength(1);
      expect(factory.calls[0]?.apiKey).toBe("my-value");
    },
    TIMEOUT_MS,
  );

  it(
    "rejects the primary model as the judge model with exit code 2",
    async () => {
      for (const command of ["judge", "run"]) {
        const options = command === "run" ? [...paths(), `--baseline=${baselineFile}`, "--update-baseline"] : paths();
        const result = await cli([command, ...options, "--judge-model=qwen/qwen3.8-27b"]);

        expect(result.code, command).toBe(CLI_EXIT_USAGE);
        expect(result.stderr, command).toContain("primary model");
        expect(result.stderr, command).toContain("qwen/qwen3.8-27b");
        expect(result.stdout, command).toBe("");
      }
      expect(await exists(baselineFile)).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    "tells that the judge was not run, and does not fail the gate because of that",
    async () => {
      expect((await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--update-baseline"])).code).toBe(CLI_EXIT_OK);

      const result = await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--report=report.md"]);

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(result.stdout.split("\n")).toContain("Faithfulness: the judge was not run.");
      expect(result.stdout.split("\n")).toContain("Gate: pass.");
      expect(await readFile(path.join(dir, "report.md"), "utf8")).toContain("The judge was not run.");
      expect(await readFile(baselineFile, "utf8")).not.toContain('"faithfulness"');
    },
    TIMEOUT_MS,
  );

  it(
    "returns 3 if a turn that was faithful in the baseline is not faithful now",
    async () => {
      expect((await cli(["judge", ...paths(), "--live", "--remaining=5"], withKey(faithfulJudge()))).code).toBe(CLI_EXIT_OK);
      expect((await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--update-baseline"])).code).toBe(CLI_EXIT_OK);
      await rm(judgeDir, { recursive: true, force: true });
      const mixed = factoryOf(() =>
        scriptedJudge((_input, callIndex) =>
          callIndex === 2 ? judgeOutput("not_faithful", "It contradicts.") : judgeOutput("faithful", "It agrees."),
        ),
      );
      expect((await cli(["judge", ...paths(), "--live", "--remaining=5"], withKey(mixed))).code).toBe(CLI_EXIT_OK);

      const result = await cli(["run", ...paths(), `--baseline=${baselineFile}`]);

      expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(result.stdout).toContain("the reply was faithful in the baseline and is not faithful now");
      expect(result.stdout.split("\n")).toContain("Faithfulness: 2 of 3 (66.7%) judged turns are faithful. Not judged: 0.");
      expect(result.stdout.split("\n")).toContain("Gate: fail.");
    },
    TIMEOUT_MS,
  );

  it(
    "does not fail the gate if the judge recordings are removed after the baseline got verdicts",
    async () => {
      expect((await cli(["judge", ...paths(), "--live", "--remaining=5"], withKey(faithfulJudge()))).code).toBe(CLI_EXIT_OK);
      expect((await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--update-baseline"])).code).toBe(CLI_EXIT_OK);
      expect(await readFile(baselineFile, "utf8")).toContain('"faithfulness": "faithful",');
      await rm(judgeDir, { recursive: true, force: true });

      const result = await cli(["run", ...paths(), `--baseline=${baselineFile}`]);

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(result.stdout.split("\n")).toContain("Faithfulness: the judge was not run.");
      expect(result.stdout.split("\n")).toContain("Gate: pass.");
    },
    TIMEOUT_MS,
  );

  it(
    "reads the judge recordings from the directory beside the recording directory, or from --judge-recordings",
    async () => {
      const otherDir = path.join(dir, "other-judge");
      await mkdir(otherDir);
      const live = await cli(["judge", ...paths(), "--judge-recordings=other-judge", "--live", "--remaining=5"], withKey(faithfulJudge()));
      expect(live.code).toBe(CLI_EXIT_OK);
      expect(await jsonFilesBelow(otherDir)).toHaveLength(2);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);

      expect((await cli(["judge", ...paths()])).stdout.split("\n")).toContain("Planned judge requests: 3");
      expect((await cli(["judge", ...paths(), "--judge-recordings=other-judge"])).stdout.split("\n")).toContain(
        "Planned judge requests: 0",
      );
      const runGiven = await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--judge-recordings=other-judge"]);
      expect(runGiven.stdout.split("\n")).toContain(FAITHFUL_3_OF_3);

      // The directory beside the recording directory: move the judge recordings there.
      expect((await cli(["run", ...paths(), `--baseline=${baselineFile}`])).stdout.split("\n")).toContain(
        "Faithfulness: the judge was not run.",
      );
      expect((await cli(["judge", ...paths(), "--live", "--remaining=5"], withKey(faithfulJudge()))).code).toBe(CLI_EXIT_OK);
      expect(await jsonFilesBelow(judgeDir)).toHaveLength(2);
      const runBeside = await cli(["run", ...paths(), `--baseline=${baselineFile}`]);
      expect(runBeside.stdout.split("\n")).toContain(FAITHFUL_3_OF_3);
    },
    TIMEOUT_MS,
  );
});

const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const LAUNCHER = path.join(PACKAGE_DIR, "scripts", "run-cli.mjs");

describe("the root eval script with the judge command", () => {
  it(
    "prints a plan and exits 0 for the judge command with no option, from the repo root",
    () => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const name of ["INIT_CWD", "GROQ_API_KEY", "GROQ_API_KEY_2", "GROQ_API_KEY_3"]) {
        delete env[name];
      }

      const result = spawnSync(process.execPath, [LAUNCHER, "judge"], { cwd: REPO_DIR, env, encoding: "utf8" });

      expect(result.status).toBe(CLI_EXIT_OK);
      expect(result.stdout.split(/\r?\n/).some((line) => line.startsWith("Planned judge requests:"))).toBe(true);
      expect(result.stdout).toContain("No request was sent.");
    },
    TIMEOUT_MS,
  );
});
