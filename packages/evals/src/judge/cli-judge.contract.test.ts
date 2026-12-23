// Contract test of subtask S5 (run 20261223-2357-e9a). The verifier wrote it from the plan, before
// the code. Do not change this file.
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
  runCli,
} from "../cli.js";
import { readRecording } from "../replay/recording-store.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "../report/testing.js";
import type { JudgeConfig } from "./config.js";
import { DEFAULT_JUDGE_KEY_ENV, formatJudgePlan } from "./cli-judge.js";
import { judgeOutput, scriptedJudge } from "./testing.js";

const NOW = "2026-12-24T10:00:00.000Z";
const TIMEOUT_MS = 60_000;
const NO_REQUEST = "No request was sent. A live run needs the options --live and --remaining=<n>.";

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface Factory {
  readonly calls: { readonly apiKey: string; readonly config: JudgeConfig }[];
  readonly create: NonNullable<CliIo["createJudgeAdapter"]>;
}

function factoryOf(make: () => LlmAdapter): Factory {
  const calls: { readonly apiKey: string; readonly config: JudgeConfig }[] = [];
  return {
    calls,
    create: (options) => {
      calls.push(options);
      return make();
    },
  };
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

describe("S5 contract: the usage text and the exit codes", () => {
  it("names the judge command, its options and the exit codes 5 and 6", async () => {
    expect([
      CLI_EXIT_OK,
      CLI_EXIT_INVALID_SCENARIOS,
      CLI_EXIT_USAGE,
      CLI_EXIT_GATE_FAILED,
      CLI_EXIT_RECORDING_PROBLEM,
      CLI_EXIT_JUDGE_PLAN_REFUSED,
      CLI_EXIT_JUDGE_INCOMPLETE,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(CLI_USAGE).toMatch(/^\s+judge\b/m);
    for (const option of ["--live", "--remaining=<n>", "--judge-model=<model>", "--judge-recordings=<path>", "--key-env=<name>"]) {
      expect(CLI_USAGE).toContain(option);
    }
    const judgePathOptions = new Set([...CLI_USAGE.matchAll(/--([a-z0-9-]+)=<path>/g)].map((match) => match[1] ?? "").filter((name) => name.includes("judge")));
    expect([...judgePathOptions]).toEqual(["judge-recordings"]);
    expect(CLI_USAGE).toMatch(/^\s+5\s/m);
    expect(CLI_USAGE).toMatch(/^\s+6\s/m);

    const stdout: string[] = [];
    const code = await runCli(["judge", "--help"], { stdout: (text) => stdout.push(text), stderr: () => {}, cwd: tmpdir() });
    expect(code).toBe(0);
    expect(stdout.join("\n")).toBe(CLI_USAGE);
  });

  it("gives the 6 lines of the plan", () => {
    expect(DEFAULT_JUDGE_KEY_ENV).toBe("GROQ_API_KEY_2");
    expect(formatJudgePlan({ model: "m/x", turns: 4, cached: 1, planned: 3, required: 5 }).split("\n")).toEqual([
      "Judge model: m/x",
      "Judge prompt version: faithfulness-v1",
      "Turns that go to the judge: 4",
      "Turns with a recorded judge response: 1",
      "Planned judge requests: 3",
      "Necessary remaining requests (planned + 10% + 1): 5",
    ]);
  });
});

describe("S5 contract: the judge command and the run command", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let judgeDir: string;
  let baselineFile: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-s5-contract-"));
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

  it(
    "prints the plan and sends no request without --live",
    async () => {
      const factory = factoryOf(() => scriptedJudge(() => judgeOutput("faithful")));
      const result = await cli(["judge", ...paths()], { createJudgeAdapter: factory.create });
      expect(result.code).toBe(0);
      const lines = result.stdout.split("\n");
      for (const line of [
        "Judge model: openai/gpt-oss-120b",
        "Judge prompt version: faithfulness-v1",
        "Turns that go to the judge: 3",
        "Turns with a recorded judge response: 0",
        "Planned judge requests: 3",
        "Necessary remaining requests (planned + 10% + 1): 5",
        NO_REQUEST,
      ]) {
        expect(lines).toContain(line);
      }
      expect(factory.calls).toHaveLength(0);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);

      const other = await cli(["judge", ...paths(), "--judge-model=openai/gpt-oss-20b"]);
      expect(other.code).toBe(0);
      expect(other.stdout.split("\n")).toContain("Judge model: openai/gpt-oss-20b");
    },
    TIMEOUT_MS,
  );

  it(
    "refuses a live run with no --remaining, with too few remaining requests, or with no key",
    async () => {
      const factory = factoryOf(() => scriptedJudge(() => judgeOutput("faithful")));
      const withKey = { createJudgeAdapter: factory.create, env: { GROQ_API_KEY_2: "test-key" } };

      const noRemaining = await cli(["judge", ...paths(), "--live"], withKey);
      expect(noRemaining.code).toBe(2);
      expect(noRemaining.stderr.startsWith("The --live option needs the --remaining=<n> option.")).toBe(true);

      const tooFew = await cli(["judge", ...paths(), "--live", "--remaining=4"], withKey);
      expect(tooFew.code).toBe(5);
      expect(tooFew.stderr).toContain("No request was sent.");
      expect(tooFew.stderr).toMatch(/\b4\b/);
      expect(tooFew.stderr).toMatch(/\b5\b/);

      const remainingOnly = await cli(["judge", ...paths(), "--remaining=5"], withKey);
      expect(remainingOnly.code).toBe(2);
      expect(remainingOnly.stderr).toContain("The --remaining option is only for a live run (--live).");

      const badNumber = await cli(["judge", ...paths(), "--live", "--remaining=-1"], withKey);
      expect(badNumber.code).toBe(2);
      expect(badNumber.stderr).toContain("The --remaining option needs a whole number that is 0 or more.");

      const noKey = await cli(["judge", ...paths(), "--live", "--remaining=5"], { createJudgeAdapter: factory.create, env: {} });
      expect(noKey.code).toBe(2);
      expect(noKey.stderr).toContain("The environment variable GROQ_API_KEY_2 is not set. No request was sent.");

      expect(factory.calls).toHaveLength(0);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "rejects the primary model as the judge model with exit code 2",
    async () => {
      for (const command of ["judge", "run"]) {
        const result = await cli([command, ...paths(), "--judge-model=qwen/qwen3.8-27b"]);
        expect(result.code, command).toBe(2);
        expect(result.stderr, command).toContain("primary model");
        expect(result.stderr, command).toContain("qwen/qwen3.8-27b");
      }
    },
    TIMEOUT_MS,
  );

  it(
    "records the judge responses with --live, and the run command then shows the score",
    async () => {
      const before = await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--update-baseline"]);
      expect(before.code).toBe(0);
      expect(before.stdout.split("\n")).toContain("Faithfulness: the judge was not run.");
      const plain = await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--report=no-judge.md"]);
      expect(plain.code).toBe(0);
      expect(plain.stdout.split("\n")).toContain("Gate: pass.");
      expect(await readFile(path.join(dir, "no-judge.md"), "utf8")).toContain("The judge was not run.");

      const factory = factoryOf(() => scriptedJudge(() => judgeOutput("faithful", "It agrees.")));
      const live = await cli(["judge", ...paths(), "--live", "--remaining=5"], {
        createJudgeAdapter: factory.create,
        env: { GROQ_API_KEY_2: "test-key" },
      });
      expect(live.code).toBe(0);
      expect(live.stdout).toContain("Judge requests sent: 3. Responses recorded: 3.");
      expect(live.stdout.split("\n").filter((line) => line.startsWith("Wrote the judge recording: "))).toHaveLength(2);
      expect(live.stdout.split("\n")).toContain("Faithfulness: 3 of 3 (100.0%) judged turns are faithful. Not judged: 0.");
      expect(`${live.stdout}\n${live.stderr}`).not.toContain("test-key");
      expect(factory.calls).toHaveLength(1);
      expect(factory.calls[0]?.apiKey).toBe("test-key");
      expect(factory.calls[0]?.config.model).toBe("openai/gpt-oss-120b");
      expect((await jsonFilesBelow(judgeDir)).length).toBe(2);
      const recording = await readRecording(path.join(judgeDir, "conversation", "order-status-basic.json"));
      expect(recording?.recordedAt).toBe(NOW);

      const update = await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--update-baseline", "--report=report.md"]);
      expect(update.code).toBe(0);
      expect(update.stdout.split("\n")).toContain("Faithfulness: 3 of 3 (100.0%) judged turns are faithful. Not judged: 0.");
      const report = await readFile(path.join(dir, "report.md"), "utf8");
      expect(report).toContain("| Faithful turns | 3 of 3 (100.0%) |");
      expect(report).toContain("| Turns that were not judged | 0 |");
      expect(await readFile(baselineFile, "utf8")).toContain('"faithfulness": "faithful",');

      const again = await cli(["run", ...paths(), `--baseline=${baselineFile}`]);
      expect(again.code).toBe(0);
      expect(again.stdout.split("\n")).toContain("Gate: pass.");

      const nothing = await cli(["judge", ...paths(), "--live", "--remaining=5"], { createJudgeAdapter: factory.create, env: {} });
      expect(nothing.code).toBe(0);
      expect(nothing.stdout).toContain("No judge request is necessary.");
      expect(factory.calls).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    "returns 3 for a faithfulness regression, and 0 after the judge recordings are removed",
    async () => {
      const faithful = factoryOf(() => scriptedJudge(() => judgeOutput("faithful", "It agrees.")));
      expect((await cli(["judge", ...paths(), "--live", "--remaining=5"], { createJudgeAdapter: faithful.create, env: { GROQ_API_KEY_2: "k" } })).code).toBe(0);
      expect((await cli(["run", ...paths(), `--baseline=${baselineFile}`, "--update-baseline"])).code).toBe(0);

      await rm(judgeDir, { recursive: true, force: true });
      const removed = await cli(["run", ...paths(), `--baseline=${baselineFile}`]);
      expect(removed.code).toBe(0);
      expect(removed.stdout.split("\n")).toContain("Faithfulness: the judge was not run.");

      const mixed = factoryOf(() =>
        scriptedJudge((_input, callIndex) =>
          callIndex === 2 ? judgeOutput("not_faithful", "It contradicts.") : judgeOutput("faithful", "It agrees."),
        ),
      );
      expect((await cli(["judge", ...paths(), "--live", "--remaining=5"], { createJudgeAdapter: mixed.create, env: { GROQ_API_KEY_2: "k" } })).code).toBe(0);
      const regression = await cli(["run", ...paths(), `--baseline=${baselineFile}`]);
      expect(regression.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(regression.stdout).toContain("the reply was faithful in the baseline and is not faithful now");
      expect(regression.stdout.split("\n")).toContain("Gate: fail.");
      expect(regression.stdout.split("\n")).toContain("Faithfulness: 2 of 3 (66.7%) judged turns are faithful. Not judged: 0.");
    },
    TIMEOUT_MS,
  );

  it(
    "returns 6 if a judge request has no complete response, and uses the key variable of --key-env",
    async () => {
      const factory = factoryOf(() => failingJudge(1));
      const result = await cli(["judge", ...paths(), "--live", "--remaining=5", "--key-env=MY_JUDGE_KEY"], {
        createJudgeAdapter: factory.create,
        env: { MY_JUDGE_KEY: "secret-value" },
      });
      expect(result.code).toBe(6);
      expect(result.stdout).toContain("Judge requests sent: 2. Responses recorded: 1.");
      expect(result.stderr.trim()).not.toBe("");
      expect(`${result.stdout}\n${result.stderr}`).not.toContain("secret-value");
      expect(factory.calls[0]?.apiKey).toBe("secret-value");
    },
    TIMEOUT_MS,
  );

  it(
    "reads the judge recordings from the directory beside the recording directory, or from --judge-recordings",
    async () => {
      const factory = factoryOf(() => scriptedJudge(() => judgeOutput("faithful")));
      const otherDir = path.join(dir, "other-judge");
      await mkdir(otherDir);
      const live = await cli(["judge", ...paths(), `--judge-recordings=${otherDir}`, "--live", "--remaining=5"], {
        createJudgeAdapter: factory.create,
        env: { GROQ_API_KEY_2: "k" },
      });
      expect(live.code).toBe(0);
      expect((await jsonFilesBelow(otherDir)).length).toBe(2);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);

      const beside = await cli(["judge", ...paths()]);
      expect(beside.stdout.split("\n")).toContain("Planned judge requests: 3");
      const given = await cli(["judge", ...paths(), `--judge-recordings=${otherDir}`]);
      expect(given.stdout.split("\n")).toContain("Planned judge requests: 0");

      const runBeside = await cli(["run", ...paths(), `--baseline=${baselineFile}`]);
      expect(runBeside.stdout.split("\n")).toContain("Faithfulness: the judge was not run.");
      const runGiven = await cli(["run", ...paths(), `--baseline=${baselineFile}`, `--judge-recordings=${otherDir}`]);
      expect(runGiven.stdout.split("\n")).toContain("Faithfulness: 3 of 3 (100.0%) judged turns are faithful. Not judged: 0.");
    },
    TIMEOUT_MS,
  );
});
