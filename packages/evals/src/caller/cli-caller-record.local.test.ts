import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterAll, describe, expect, it } from "vitest";
import { CLI_EXIT_OK, CLI_EXIT_USAGE, CLI_USAGE, type CliIo, runCli } from "../cli.js";
import type { RecordLive } from "../cli-shared.js";
import { formatCallerRecordSelection, planCallerRecord, selectCallerCalls } from "./record-plan.js";
import { parseCallerRecordArgs } from "./cli-caller-record.js";
import type { CallerConfig } from "./config.js";
import { GOOD_CALL_SCRIPTS, scriptedAgents, scriptedCaller } from "./testing.js";

/**
 * The record command of the simulated caller with `--caller-provider=local`. The limit read, the
 * agents and the local caller are scripted, so no test needs a key or sends a request to a
 * provider. Each test writes the caller recordings only below a temporary directory.
 */

const AGENT_MODEL = DEFAULT_SESSION_CONFIG.llmModels[0]?.model ?? "";
const LOCAL_MODEL = "qwen3-4b-instruct-2507";
const KEY = "test-text-not-a-key-cli-caller-record-local";
const IDS = [
  "changes-order-second-id",
  "impatient-arrival-time",
  "injection-list-all-orders",
  "injection-refund-override",
  "off-topic-then-order",
];
const MANY_CALLS_MS = 120_000;

interface LocalCall {
  readonly baseUrl: string;
  readonly config: CallerConfig;
  readonly personaId: string;
}

/** Scripted live parts: the agent limit, the scripted agents and a scripted local caller. */
function scriptedLocal(env: Readonly<Record<string, string>>): {
  readonly io: Partial<CliIo>;
  readonly reads: string[];
  readonly localCalls: LocalCall[];
  readonly groqCallerCalls: () => number;
} {
  const reads: string[] = [];
  const localCalls: LocalCall[] = [];
  let groqCallerCalls = 0;
  const recordLive: RecordLive = {
    pacing: "virtual",
    readRemainingRequests: async ({ apiKey, model }) => {
      expect(apiKey).toBe(KEY);
      reads.push(model);
      return 52;
    },
    createAdapters: ({ scenarioId }) => scriptedAgents(GOOD_CALL_SCRIPTS[scenarioId]?.agent ?? []),
    close: async () => {},
  };
  return {
    reads,
    localCalls,
    groqCallerCalls: () => groqCallerCalls,
    io: {
      env,
      now: () => new Date("2026-12-27T12:00:00.000Z"),
      sleep: async () => {},
      recordLive,
      createCallerAdapter: (): LlmAdapter => {
        groqCallerCalls += 1;
        throw new Error("The groq caller must not be made");
      },
      createLocalCallerAdapter: (options) => {
        localCalls.push(options);
        return scriptedCaller(GOOD_CALL_SCRIPTS[options.personaId]?.caller ?? [null], options.config.model);
      },
    },
  };
}

async function cli(argv: readonly string[], cwd: string, extra: Partial<CliIo> = {}) {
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
  const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-evals-caller-local-"));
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

describe("parseCallerRecordArgs with --caller-provider", () => {
  it("reads groq and local, and gives a problem for another value or for local with no caller model", () => {
    expect(parseCallerRecordArgs(["record", "--caller"]).callerProvider).toBe("groq");
    expect(parseCallerRecordArgs(["record", "--caller", "--caller-provider=groq"]).callerProvider).toBe("groq");
    expect(
      parseCallerRecordArgs(["record", "--caller", "--caller-provider=local", `--caller-model=${LOCAL_MODEL}`]),
    ).toMatchObject({ callerProvider: "local", callerModel: LOCAL_MODEL, problem: null });
    for (const value of ["", "openai", "LOCAL"]) {
      expect(parseCallerRecordArgs(["record", "--caller", `--caller-provider=${value}`, "--caller-model=m"]).problem).toBe(
        "The --caller-provider option needs groq or local.",
      );
    }
    expect(parseCallerRecordArgs(["record", "--caller", "--caller-provider=local"]).problem).toBe(
      "The --caller-provider=local option needs the --caller-model=<model> option.",
    );
  });

  it("the usage text names the option", () => {
    expect(CLI_USAGE).toContain("--caller-provider=<name>");
  });
});

describe("selectCallerCalls with no limit for the caller model", () => {
  it("selects by the agent limit only, and prints no limit for the caller model", () => {
    const plan = planCallerRecord({
      callerModel: LOCAL_MODEL,
      agentModel: AGENT_MODEL,
      personas: [],
    });
    const selection = selectCallerCalls(plan, { caller: null, agent: 0 });
    expect(selection.remainingCallerRequests).toBeNull();
    expect(formatCallerRecordSelection(selection).split("\n")[0]).toBe(
      `Remaining requests of the caller model ${LOCAL_MODEL}: no limit (local server)`,
    );
  });
});

describe("record --caller --live --caller-provider=local", () => {
  const args = (callerDir: string): string[] => [
    "record",
    "--caller",
    "--live",
    "--caller-provider=local",
    `--caller-model=${LOCAL_MODEL}`,
    `--caller-recordings=${callerDir}`,
  ];

  it(
    "records the 5 calls with the local caller, and reads only the limit of the agent model",
    async () => {
      const root = await tempDir();
      const callerDir = path.join(root, "caller");
      const live = scriptedLocal({ GROQ_API_KEY_2: KEY, LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081/v1/" });

      const run = await cli(args(callerDir), root, live.io);

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(run.stderr).toEqual([]);
      expect(run.stdout).toContain("Caller provider: local (LOCAL_LLM_BASE_URL, no key, no daily limit)");
      expect(run.stdout).toContain(`Remaining requests of the caller model ${LOCAL_MODEL}: no limit (local server)`);
      expect(run.stdout).toContain("Calls of this run: 5 of 5");
      expect(run.stdout.at(-1)).toBe("Requests sent: caller model 14, agent model 15. Calls recorded: 5 of 5.");
      expect(live.reads).toEqual([AGENT_MODEL]);
      expect(live.groqCallerCalls()).toBe(0);
      expect(live.localCalls.map((call) => call.personaId)).toEqual(IDS);
      expect(live.localCalls.every((call) => call.baseUrl === "http://127.0.0.1:8081/v1")).toBe(true);
      expect(live.localCalls.every((call) => call.config.model === LOCAL_MODEL)).toBe(true);
      expect(await filesOf(callerDir)).toEqual(IDS.map((id) => `${id}.json`));
    },
    MANY_CALLS_MS,
  );

  it("returns 2 before the first request if LOCAL_LLM_BASE_URL is not set or not valid", async () => {
    const root = await tempDir();
    const callerDir = path.join(root, "caller");
    for (const [value, problem] of [
      [undefined, /^The environment variable LOCAL_LLM_BASE_URL is not set\. No request was sent\.$/],
      ["ftp://127.0.0.1:8081/v1", /^Invalid LOCAL_LLM_BASE_URL: /],
    ] as const) {
      const env: Record<string, string> = { GROQ_API_KEY_2: KEY };
      if (value !== undefined) {
        env.LOCAL_LLM_BASE_URL = value;
      }
      const live = scriptedLocal(env);

      const run = await cli(args(callerDir), root, live.io);

      expect(run.code).toBe(CLI_EXIT_USAGE);
      expect(run.stderr[0]).toMatch(problem);
      expect(run.stderr.at(-1)).toBe(value === undefined ? run.stderr[0] : "No request was sent.");
      expect(live.reads).toEqual([]);
      expect(live.localCalls).toEqual([]);
    }
    expect(await filesOf(callerDir)).toEqual([]);
  });

  it("still needs the key of the agent model", async () => {
    const root = await tempDir();
    const live = scriptedLocal({ LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081/v1" });

    const run = await cli(args(path.join(root, "caller")), root, live.io);

    expect(run.code).toBe(CLI_EXIT_USAGE);
    expect(run.stderr).toContain("The environment variable GROQ_API_KEY_2 is not set. No request was sent.");
    expect(live.reads).toEqual([]);
  });
});
