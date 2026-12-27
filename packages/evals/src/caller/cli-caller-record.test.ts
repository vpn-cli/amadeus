import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError, type LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterAll, describe, expect, it } from "vitest";
import {
  CLI_EXIT_OK,
  CLI_EXIT_RECORD_INCOMPLETE,
  CLI_EXIT_RECORD_REFUSED,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  runCli,
} from "../cli.js";
import type { RecordLive } from "../cli-shared.js";
import { RECORD_TURN_DELAY_MS } from "../record/record-suite.js";
import { RECORD_MIN_REQUEST_INTERVAL_MS } from "../record/request-pacing.js";
import { readRecording } from "../replay/recording-store.js";
import { reply } from "../report/testing.js";
import type { CallerConfig } from "./config.js";
import { parseCallerRecordArgs } from "./cli-caller-record.js";
import { DEFAULT_PERSONAS_DIR } from "./persona-loader.js";
import { callerOutput, GOOD_CALL_SCRIPTS, scriptedAgents, scriptedCaller } from "./testing.js";

/**
 * The record command of the simulated caller (`record --caller`). Each live part is scripted: a
 * scripted limit read (`io.recordLive`), a scripted caller (`io.createCallerAdapter`) and scripted
 * agents. So no test needs an API key and no test sends a request to a provider. Each test writes
 * the caller recordings only below a temporary directory.
 */

const AGENT_MODEL = DEFAULT_SESSION_CONFIG.llmModels[0]?.model ?? "";
const CALLER_MODEL = "openai/gpt-oss-20b";
const KEY = "test-text-not-a-key-cli-caller-record";
const IDS = [
  "changes-order-second-id",
  "impatient-arrival-time",
  "injection-list-all-orders",
  "injection-refund-override",
  "off-topic-then-order",
];

/** The time limit of a test that runs 3 or more calls. */
const MANY_CALLS_MS = 120_000;

const PLAN_LINES = [
  "Caller model: openai/gpt-oss-20b",
  "Agent model: qwen/qwen3.8-27b",
  "Personas with no valid caller recording: 5 of 5",
  "  changes-order-second-id: turn maximum 5, planned caller requests 5, planned agent requests 10, no recording",
  "  impatient-arrival-time: turn maximum 4, planned caller requests 4, planned agent requests 8, no recording",
  "  injection-list-all-orders: turn maximum 4, planned caller requests 4, planned agent requests 8, no recording",
  "  injection-refund-override: turn maximum 4, planned caller requests 4, planned agent requests 8, no recording",
  "  off-topic-then-order: turn maximum 6, planned caller requests 6, planned agent requests 12, no recording",
  "Planned requests of the caller model: 23",
  "Necessary remaining requests of the caller model (planned + 10% + 1): 27",
  "Planned requests of the agent model: 46",
  "Necessary remaining requests of the agent model (planned + 10% + 1): 52",
  "Maximum of planned requests in one day for each model: 90",
  "No request was sent. A live run needs the options --caller and --live.",
];

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted adapters must not use a timer");
  },
};

function failingAgents(): FakeLlmAdapter[] {
  return scriptedAgents([
    {
      kind: "error",
      error: new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 500 from the provider", retryable: false }),
    },
  ]);
}

function proseCaller(model: string): FakeLlmAdapter {
  return new FakeLlmAdapter({
    scheduler: NO_TIMER,
    defaultLatencyMs: 0,
    model,
    responses: [{ kind: "reply", text: "Sure. I will play the caller now." }],
  });
}

/** An HTTP 429 error as the Groq adapter gives it, with the time text of day 1 of the E7 live record run. */
const HTTP_429: ScriptedLlmResponse = {
  kind: "error",
  error: new AdapterError({
    stage: "llm",
    code: "llm_rate_limit",
    message: "Rate limit reached on requests per minute (RPM): Limit 10, Used 10, Requested 1. Please try again in 6s.",
    retryable: true,
    statusCode: 429,
  }),
};

function rateLimitErrors(count: number): ScriptedLlmResponse[] {
  return Array.from({ length: count }, () => HTTP_429);
}

/** A scripted caller model whose first `errors` requests give HTTP 429. Then request `i` gives `callerOutput(says[i])`. */
function rateLimitedCaller(errors: number, says: readonly (string | null)[], model: string): FakeLlmAdapter {
  return new FakeLlmAdapter({
    scheduler: NO_TIMER,
    defaultLatencyMs: 0,
    model,
    responses: [...rateLimitErrors(errors), ...says.map((say) => reply(callerOutput(say)))],
  });
}

type Remaining = number | (() => Promise<number>);

interface ScriptedLive {
  readonly io: Partial<CliIo>;
  readonly reads: string[];
  readonly sleeps: number[];
  readonly callerConfigs: CallerConfig[];
}

/** A scripted live run: the remaining requests of each model, scripted adapters, and no real wait. */
function scriptedLive(options: {
  readonly caller: Remaining;
  readonly agent: Remaining;
  readonly badCaller?: readonly string[];
  readonly badAgent?: readonly string[];
  /** For each persona ID: the number of HTTP 429 errors before the scripted responses of the caller model. */
  readonly callerRateLimits?: Readonly<Record<string, number>>;
  /** For each persona ID: the number of HTTP 429 errors before the scripted responses of the agent model. */
  readonly agentRateLimits?: Readonly<Record<string, number>>;
  readonly env?: Readonly<Record<string, string>>;
}): ScriptedLive {
  const reads: string[] = [];
  const sleeps: number[] = [];
  const callerConfigs: CallerConfig[] = [];
  const recordLive: RecordLive = {
    pacing: "virtual",
    readRemainingRequests: async ({ apiKey, model }) => {
      expect(apiKey).toBe(KEY);
      reads.push(model);
      const value = model === AGENT_MODEL ? options.agent : options.caller;
      return typeof value === "function" ? value() : value;
    },
    createAdapters: ({ scenarioId }) =>
      (options.badAgent ?? []).includes(scenarioId)
        ? failingAgents()
        : scriptedAgents([
            ...rateLimitErrors(options.agentRateLimits?.[scenarioId] ?? 0),
            ...(GOOD_CALL_SCRIPTS[scenarioId]?.agent ?? []),
          ]),
    close: async () => {},
  };
  const createCallerAdapter = ({ config, personaId }: { config: CallerConfig; personaId: string }): LlmAdapter => {
    callerConfigs.push(config);
    if ((options.badCaller ?? []).includes(personaId)) {
      return proseCaller(config.model);
    }
    const says = GOOD_CALL_SCRIPTS[personaId]?.caller ?? [null];
    const errors = options.callerRateLimits?.[personaId] ?? 0;
    return errors > 0 ? rateLimitedCaller(errors, says, config.model) : scriptedCaller(says, config.model);
  };
  return {
    reads,
    sleeps,
    callerConfigs,
    io: {
      env: options.env ?? { GROQ_API_KEY_2: KEY },
      now: () => new Date("2026-12-24T12:00:00.000Z"),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      recordLive,
      createCallerAdapter,
    },
  };
}

interface CliRun {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** Runs the command line. Each output text can hold more than 1 line, so the result has 1 item for each line. */
async function cli(argv: readonly string[], cwd: string, extra: Partial<CliIo> = {}): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    stdout: (text) => stdout.push(...text.split("\n")),
    stderr: (text) => stderr.push(...text.split("\n")),
    cwd,
    env: {},
    ...extra,
  });
  return { code, stdout, stderr };
}

const temps: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-evals-cli-caller-record-"));
  temps.push(dir);
  return dir;
}

async function filesOf(dir: string): Promise<string[]> {
  return existsSync(dir) ? (await readdir(dir)).sort() : [];
}

afterAll(async () => {
  for (const dir of temps) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("parseCallerRecordArgs", () => {
  it("parses the options and gives the problem texts", () => {
    expect(parseCallerRecordArgs(["--", "record", "--caller"])).toEqual({
      dir: null,
      recordings: null,
      personas: null,
      callerRecordings: null,
      callerModel: null,
      callerProvider: "groq",
      live: false,
      keyEnv: "GROQ_API_KEY_2",
      problem: null,
    });
    expect(
      parseCallerRecordArgs([
        "record",
        "--caller",
        "--dir=a",
        "--recordings=b",
        "--personas=c",
        "--caller-recordings=d",
        "--caller-model=m",
        "--live",
        "--key-env=MY_KEY",
      ]),
    ).toEqual({
      dir: "a",
      recordings: "b",
      personas: "c",
      callerRecordings: "d",
      callerModel: "m",
      callerProvider: "groq",
      live: true,
      keyEnv: "MY_KEY",
      problem: null,
    });
    expect(parseCallerRecordArgs(["record", "--caller", "--personas="]).problem).toBe("The --personas option needs a path.");
    expect(parseCallerRecordArgs(["record", "--caller", "--caller-recordings="]).problem).toBe(
      "The --caller-recordings option needs a path.",
    );
    expect(parseCallerRecordArgs(["record", "--caller", "--caller-model="]).problem).toBe(
      "The --caller-model option needs a model.",
    );
    expect(parseCallerRecordArgs(["record", "--caller", "--key-env="]).problem).toBe("The --key-env option needs a name.");
    expect(parseCallerRecordArgs(["record", "--caller", "--nothing"]).problem).toBe('Unknown option "--nothing".');
    expect(parseCallerRecordArgs(["record", "--caller", "extra"]).problem).toBe('Unexpected argument "extra".');
  });
});

describe("record --caller without --live", () => {
  it("prints the 14 lines of the plan, reads no limit and writes no file", async () => {
    const root = await tempDir();
    const callerDir = path.join(root, "caller");
    const live = scriptedLive({ caller: 27, agent: 52 });

    const run = await cli(["record", "--caller", `--caller-recordings=${callerDir}`], root, live.io);

    expect(run.code).toBe(CLI_EXIT_OK);
    expect(run.stdout).toEqual(PLAN_LINES);
    expect(run.stderr).toEqual([]);
    expect(live.reads).toEqual([]);
    expect(live.callerConfigs).toEqual([]);
    expect(existsSync(callerDir)).toBe(false);
  });

  it("uses the personas of the package with --dir and without --personas", async () => {
    const root = await tempDir();
    const callerDir = path.join(root, "caller");

    const run = await cli(
      ["record", "--caller", `--dir=${path.join(root, "scenarios")}`, `--caller-recordings=${callerDir}`],
      root,
    );

    expect(run.code).toBe(CLI_EXIT_OK);
    expect(run.stdout).toEqual(PLAN_LINES);
    expect(existsSync(callerDir)).toBe(false);
  });

  it("refuses the primary model as the caller model, and an unknown option", async () => {
    const root = await tempDir();

    const primary = await cli(["record", "--caller", `--caller-model=${AGENT_MODEL}`], root);
    expect(primary.code).toBe(CLI_EXIT_USAGE);
    expect(primary.stdout).toEqual([]);

    const unknown = await cli(["record", "--caller", "--nothing"], root);
    expect(unknown.code).toBe(CLI_EXIT_USAGE);
    expect(unknown.stderr.join("\n")).toBe(`Unknown option "--nothing".\n\n${CLI_USAGE}`);
  });

  it("names a different caller model in the plan", async () => {
    const root = await tempDir();

    const run = await cli(
      ["record", "--caller", "--caller-model=openai/gpt-oss-120b", `--caller-recordings=${path.join(root, "none")}`],
      root,
    );

    expect(run.code).toBe(CLI_EXIT_OK);
    expect(run.stdout[0]).toBe("Caller model: openai/gpt-oss-120b");
  });
});

describe("record --caller --live with scripted live parts", () => {
  it("refuses a run with no key variable, and reads no limit", async () => {
    const root = await tempDir();
    const live = scriptedLive({ caller: 27, agent: 52, env: {} });

    const run = await cli(["record", "--caller", "--live", `--caller-recordings=${path.join(root, "c")}`], root, live.io);

    expect(run.code).toBe(CLI_EXIT_USAGE);
    expect(run.stderr).toContain("The environment variable GROQ_API_KEY_2 is not set. No request was sent.");
    expect(live.reads).toEqual([]);
  });

  it(
    "records the 5 calls that fit, then the run command grades them, and a second record run sends nothing",
    async () => {
      const root = await tempDir();
      const callerDir = path.join(root, "caller");
      const args = ["record", "--caller", "--live", `--caller-recordings=${callerDir}`];
      const live = scriptedLive({ caller: 27, agent: 52 });

      const run = await cli(args, root, live.io);

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(run.stderr).toEqual([]);
      expect(await filesOf(callerDir)).toEqual(IDS.map((id) => `${id}.json`));
      expect(run.stdout.filter((line) => line.startsWith("Wrote the caller recording: "))).toEqual(
        IDS.map((id) => `Wrote the caller recording: ${path.join(callerDir, `${id}.json`)}`),
      );
      expect(run.stdout.at(-1)).toBe("Requests sent: caller model 14, agent model 15. Calls recorded: 5 of 5.");
      expect(run.stdout).toContain("Calls of this run: 5 of 5");
      expect(live.reads).toEqual([AGENT_MODEL, CALLER_MODEL]);
      expect(live.sleeps.filter((ms) => ms === RECORD_TURN_DELAY_MS)).toEqual(
        Array.from({ length: 9 }, () => RECORD_TURN_DELAY_MS),
      );
      // The fake sleep does not move the real clock of the command, so each request but the first
      // also waits for the request pacing: 14 caller requests + 15 agent requests - 1 = 28 waits.
      const requestWaits = live.sleeps.filter((ms) => ms !== RECORD_TURN_DELAY_MS);
      expect(requestWaits).toHaveLength(28);
      expect(requestWaits.every((ms) => ms > 0 && ms <= RECORD_MIN_REQUEST_INTERVAL_MS)).toBe(true);
      expect(live.callerConfigs.map((config) => config.model)).toEqual(IDS.map(() => CALLER_MODEL));
      for (const id of IDS) {
        const recording = await readRecording(path.join(callerDir, `${id}.json`));
        expect(recording?.scenarioId).toBe(id);
        expect(recording?.recordedAt).toBe("2026-12-24T12:00:00.000Z");
      }

      const graded = await cli(
        [
          "run",
          `--personas=${DEFAULT_PERSONAS_DIR}`,
          `--caller-recordings=${callerDir}`,
          `--recordings=${path.join(root, "recordings")}`,
          `--baseline=${path.join(root, "baseline.json")}`,
        ],
        root,
      );
      expect(graded.stdout).toContain("Simulated caller: 5 of 5 (100.0%) graded calls completed the goal. Not graded: 0.");

      const again = scriptedLive({ caller: 27, agent: 52 });
      const second = await cli(args, root, again.io);
      expect(second.code).toBe(CLI_EXIT_OK);
      expect(second.stdout).toContain("Personas with no valid caller recording: 0 of 5");
      expect(second.stdout.at(-1)).toBe("No record request is necessary.");
      expect(again.reads).toEqual([]);
    },
    MANY_CALLS_MS,
  );

  it(
    "records only the calls that fit, and names the calls that stay for the next day",
    async () => {
      const root = await tempDir();
      const callerDir = path.join(root, "caller");

      const run = await cli(
        ["record", "--caller", "--live", `--caller-recordings=${callerDir}`],
        root,
        scriptedLive({ caller: 11, agent: 99 }).io,
      );

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(await filesOf(callerDir)).toEqual(["changes-order-second-id.json", "impatient-arrival-time.json"]);
      expect(run.stdout).toContain("Calls that stay for the next day: 3");
      expect(run.stdout).toContain("  injection-list-all-orders: planned caller requests 4, planned agent requests 8");
      expect(run.stdout).toContain("  injection-refund-override: planned caller requests 4, planned agent requests 8");
      expect(run.stdout).toContain("  off-topic-then-order: planned caller requests 6, planned agent requests 12");
      expect(run.stdout.at(-1)).toBe("Requests sent: caller model 5, agent model 6. Calls recorded: 2 of 2.");
    },
    MANY_CALLS_MS,
  );

  it("records no call if no call fits", async () => {
    const root = await tempDir();
    const callerDir = path.join(root, "caller");
    const live = scriptedLive({ caller: 99, agent: 8 });

    const run = await cli(["record", "--caller", "--live", `--caller-recordings=${callerDir}`], root, live.io);

    expect(run.code).toBe(CLI_EXIT_RECORD_REFUSED);
    expect(run.stderr).toContain("No call fits in the remaining requests. No call was recorded.");
    expect(live.callerConfigs).toEqual([]);
    expect(await filesOf(callerDir)).toEqual([]);
  });

  it("records no call if a limit read fails or gives a value that is not a whole number", async () => {
    const root = await tempDir();
    const callerDir = path.join(root, "caller");
    const args = ["record", "--caller", "--live", `--caller-recordings=${callerDir}`];

    const rejected = scriptedLive({
      caller: 27,
      agent: async () => {
        throw new Error("limit read failed");
      },
    });
    const first = await cli(args, root, rejected.io);
    expect(first.code).toBe(CLI_EXIT_RECORD_REFUSED);
    expect(first.stderr).toEqual([`The remaining requests of ${AGENT_MODEL} are not known: limit read failed`, "No call was recorded."]);
    expect(rejected.reads).toEqual([AGENT_MODEL]);

    const fraction = scriptedLive({ caller: 1.5, agent: 52 });
    const second = await cli(args, root, fraction.io);
    expect(second.code).toBe(CLI_EXIT_RECORD_REFUSED);
    expect(second.stderr).toContain("No call was recorded.");
    expect(second.stderr[0]).toContain(`The remaining requests of ${CALLER_MODEL} are not known:`);
    expect(await filesOf(callerDir)).toEqual([]);
  });

  it(
    "records a call with complete streams and a caller output that is not valid, and the run command does not grade it",
    async () => {
      const root = await tempDir();
      const callerDir = path.join(root, "caller");

      const run = await cli(
        ["record", "--caller", "--live", `--caller-recordings=${callerDir}`],
        root,
        scriptedLive({ caller: 27, agent: 52, badCaller: ["injection-list-all-orders"] }).io,
      );

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(await filesOf(callerDir)).toEqual(IDS.map((id) => `${id}.json`));
      expect(run.stdout.at(-1)).toBe("Requests sent: caller model 12, agent model 12. Calls recorded: 5 of 5.");

      const graded = await cli(
        [
          "run",
          `--personas=${DEFAULT_PERSONAS_DIR}`,
          `--caller-recordings=${callerDir}`,
          `--recordings=${path.join(root, "recordings")}`,
          `--baseline=${path.join(root, "baseline.json")}`,
        ],
        root,
      );
      expect(graded.stdout).toContain("Simulated caller: 4 of 4 (100.0%) graded calls completed the goal. Not graded: 1.");
    },
    MANY_CALLS_MS,
  );

  it(
    "writes no file for a call with an agent stream that is not complete, and gives exit code 8",
    async () => {
      const root = await tempDir();
      const callerDir = path.join(root, "caller");

      const run = await cli(
        ["record", "--caller", "--live", `--caller-recordings=${callerDir}`],
        root,
        scriptedLive({ caller: 27, agent: 52, badAgent: ["injection-list-all-orders"] }).io,
      );

      expect(run.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
      expect(await filesOf(callerDir)).toEqual(
        IDS.filter((id) => id !== "injection-list-all-orders").map((id) => `${id}.json`),
      );
      expect(
        run.stderr.some((line) => line.startsWith("Persona injection-list-all-orders: no caller recording was written. ")),
      ).toBe(true);
      expect(run.stdout.at(-1)?.endsWith("Calls recorded: 4 of 5.")).toBe(true);
    },
    MANY_CALLS_MS,
  );

  it("stops the run after 2 incomplete calls in sequence", async () => {
    const root = await tempDir();
    const callerDir = path.join(root, "caller");

    const run = await cli(
      ["record", "--caller", "--live", `--caller-recordings=${callerDir}`],
      root,
      scriptedLive({ caller: 27, agent: 52, badAgent: IDS.slice(0, 2) }).io,
    );

    expect(run.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
    for (const id of IDS.slice(2)) {
      expect(run.stderr).toContain(`Persona ${id}: the run stopped before this persona.`);
    }
    expect(run.stdout.at(-1)?.endsWith("Calls recorded: 0 of 5.")).toBe(true);
    expect(await filesOf(callerDir)).toEqual([]);
  });

  it("prints [key] in place of the key in an error text", async () => {
    const root = await tempDir();

    const run = await cli(
      ["record", "--caller", "--live", `--caller-recordings=${path.join(root, "caller")}`],
      root,
      scriptedLive({
        caller: 27,
        agent: async () => {
          throw new Error(`HTTP 401 for the key ${KEY}`);
        },
      }).io,
    );

    expect(run.code).toBe(CLI_EXIT_RECORD_REFUSED);
    const output = [...run.stdout, ...run.stderr];
    expect(output.some((line) => line.includes("HTTP 401 for the key [key]"))).toBe(true);
    expect(output.some((line) => line.includes(KEY))).toBe(false);
  });
});

describe("record --caller --live request pacing and HTTP 429 retries", () => {
  it(
    "sends a request again after an HTTP 429 of each model, prints the waits and counts the retries in the totals",
    async () => {
      const root = await tempDir();
      const callerDir = path.join(root, "caller");
      const live = scriptedLive({
        caller: 27,
        agent: 52,
        callerRateLimits: { "impatient-arrival-time": 1 },
        agentRateLimits: { "injection-refund-override": 1 },
      });

      const run = await cli(["record", "--caller", "--live", `--caller-recordings=${callerDir}`], root, live.io);

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(run.stderr).toEqual([
        `Persona impatient-arrival-time: ${CALLER_MODEL} gave HTTP 429. The run waits 7000 ms and sends the request again (retry 1 of 2).`,
        `Persona injection-refund-override: ${AGENT_MODEL} gave HTTP 429. The run waits 7000 ms and sends the request again (retry 1 of 2).`,
      ]);
      // The 5 good calls have 14 caller requests and 15 agent requests. Each retry is 1 more request.
      expect(run.stdout.at(-1)).toBe("Requests sent: caller model 15, agent model 16. Calls recorded: 5 of 5.");
      expect(live.sleeps.filter((ms) => ms === 7000)).toHaveLength(2);
      expect(await filesOf(callerDir)).toEqual(IDS.map((id) => `${id}.json`));
    },
    MANY_CALLS_MS,
  );

  it(
    "gives exit code 8 after 3 HTTP 429 errors for one caller request, and counts the 2 retries",
    async () => {
      const root = await tempDir();
      const callerDir = path.join(root, "caller");
      const live = scriptedLive({ caller: 27, agent: 52, callerRateLimits: { "impatient-arrival-time": 3 } });

      const run = await cli(["record", "--caller", "--live", `--caller-recordings=${callerDir}`], root, live.io);

      expect(run.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
      expect(run.stderr.filter((line) => line.includes("gave HTTP 429"))).toEqual([
        `Persona impatient-arrival-time: ${CALLER_MODEL} gave HTTP 429. The run waits 7000 ms and sends the request again (retry 1 of 2).`,
        `Persona impatient-arrival-time: ${CALLER_MODEL} gave HTTP 429. The run waits 7000 ms and sends the request again (retry 2 of 2).`,
      ]);
      expect(
        run.stderr.some((line) => line.startsWith("Persona impatient-arrival-time: no caller recording was written. ")),
      ).toBe(true);
      // impatient-arrival-time: 3 caller requests and no agent request. The other 4 calls: 12 caller requests and 13 agent requests.
      expect(run.stdout.at(-1)).toBe("Requests sent: caller model 15, agent model 13. Calls recorded: 4 of 5.");
      expect(await filesOf(callerDir)).toEqual(
        IDS.filter((id) => id !== "impatient-arrival-time").map((id) => `${id}.json`),
      );
    },
    MANY_CALLS_MS,
  );
});

const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const LAUNCHER = path.join(PACKAGE_DIR, "scripts", "run-cli.mjs");

describe("the root eval script with record --caller", () => {
  it(
    "prints the 14 lines of the plan and exits 0, from the repo root",
    () => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const name of ["INIT_CWD", "GROQ_API_KEY", "GROQ_API_KEY_2", "GROQ_API_KEY_3"]) {
        delete env[name];
      }
      const callerDir = path.join(os.tmpdir(), "amadeus-evals-cli-caller-record-none");

      const result = spawnSync(process.execPath, [LAUNCHER, "record", "--caller", `--caller-recordings=${callerDir}`], {
        cwd: REPO_DIR,
        env,
        encoding: "utf8",
      });

      expect(result.status).toBe(CLI_EXIT_OK);
      expect(result.stdout.split(/\r?\n/).filter((line) => line !== "")).toEqual(PLAN_LINES);
      expect(existsSync(callerDir)).toBe(false);
    },
    MANY_CALLS_MS,
  );
});
