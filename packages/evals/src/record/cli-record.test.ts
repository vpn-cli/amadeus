import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import type { GroqFetch } from "@amadeus/server/src/adapters/llm/groq.js";
import { AdapterError, type LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLI_EXIT_INVALID_SCENARIOS,
  CLI_EXIT_OK,
  CLI_EXIT_RECORD_INCOMPLETE,
  CLI_EXIT_RECORD_REFUSED,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  runCli,
} from "../cli.js";
import { DEFAULT_LIVE_KEY_ENV, type RecordLive } from "../cli-shared.js";
import { runSuite } from "../report/run-suite.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir, TEST_MODEL } from "../report/testing.js";
import { parseRecordArgs } from "./cli-record.js";
import { createRecordLive } from "./live.js";
import { RECORD_TURN_DELAY_MS } from "./record-suite.js";
import { RECORD_MIN_REQUEST_INTERVAL_MS } from "./request-pacing.js";

/**
 * Tests of the record command (`pnpm eval record`). Each live test gives `io.recordLive` with
 * scripted fake LLM adapters, virtual pacing, no wait and a fixed time. No test sends a request to a
 * provider, and each key is a test value in `io.env`.
 */

const NOW = "2026-12-24T09:30:00.000Z";
const TIMEOUT_MS = 60_000;
const TEST_KEY = "test-key-of-the-record-run";
const IDS = ["claimed-check-first-order", "near-miss-shipping-time", "order-status-basic"] as const;
const NO_REQUEST = "No request was sent. A live run needs the option --live.";

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

function errorResponse(message = "HTTP 429 Too Many Requests"): readonly ScriptedLlmResponse[] {
  return [{ kind: "error", error: new AdapterError({ stage: "llm", code: "llm_rate_limit", message, retryable: true }) }];
}

interface Scripted {
  readonly live: RecordLive;
  readonly reads: { readonly apiKey: string; readonly model: string }[];
  readonly creates: { readonly apiKey: string; readonly scenarioId: string }[];
  /** The fake adapters of each scenario, in the sequence of the models of the session config. */
  readonly fakes: Map<string, FakeLlmAdapter[]>;
  readonly order: string[];
  readonly requests: () => number;
  readonly closes: () => number;
}

/** A scripted RecordLive with FakeLlmAdapter objects. Only the adapter of the first model has responses. */
function scripted(
  remaining: () => Promise<number>,
  responses: Readonly<Record<string, readonly ScriptedLlmResponse[]>> = GOOD_RESPONSES,
  order: string[] = [],
): Scripted {
  const reads: { readonly apiKey: string; readonly model: string }[] = [];
  const creates: { readonly apiKey: string; readonly scenarioId: string }[] = [];
  const fakes = new Map<string, FakeLlmAdapter[]>();
  let requests = 0;
  let closes = 0;
  const live: RecordLive = {
    pacing: "virtual",
    readRemainingRequests: async (input) => {
      reads.push(input);
      return remaining();
    },
    createAdapters: (input) => {
      creates.push(input);
      const list = DEFAULT_SESSION_CONFIG.llmModels.map(
        (entry, index) =>
          new FakeLlmAdapter({
            scheduler: NO_TIMER,
            defaultLatencyMs: 0,
            model: entry.model,
            responses: index === 0 ? (responses[input.scenarioId] ?? []) : [],
          }),
      );
      fakes.set(input.scenarioId, list);
      return list.map(
        (fake): LlmAdapter => ({
          name: fake.name,
          model: fake.model,
          stream: (...args: Parameters<FakeLlmAdapter["stream"]>) => {
            requests += 1;
            order.push("adapter-request");
            return fake.stream(...args);
          },
        }),
      );
    },
    close: async () => {
      closes += 1;
    },
  };
  return { live, reads, creates, fakes, order, requests: () => requests, closes: () => closes };
}

function remains(value: number): () => Promise<number> {
  return async () => value;
}

interface Run {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

let dir: string;
let scenariosDir: string;
let recordingsDir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "cli-record-"));
  scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
  recordingsDir = path.join(dir, "recordings");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function options(...extra: string[]): string[] {
  return ["record", `--dir=${scenariosDir}`, `--recordings=${recordingsDir}`, ...extra];
}

async function run(
  argv: readonly string[],
  live: RecordLive | null,
  env: Readonly<Record<string, string | undefined>> = { [DEFAULT_LIVE_KEY_ENV]: TEST_KEY },
): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: (text) => stdout.push(...text.split("\n")),
    stderr: (text) => stderr.push(...text.split("\n")),
    cwd: dir,
    env,
    now: () => new Date(NOW),
    sleep: async () => {},
    ...(live === null ? {} : { recordLive: live }),
  };
  const code = await runCli(argv, io);
  return { code, stdout, stderr };
}

async function filesOf(): Promise<string[]> {
  if (!existsSync(recordingsDir)) {
    return [];
  }
  const entries = await readdir(recordingsDir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(recordingsDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

function file(id: string): string {
  return `conversation/${id}.json`;
}

async function statusOf(): Promise<Record<string, string>> {
  const suite = await runSuite({ scenariosDir, recordingsDir });
  return Object.fromEntries(suite.scenarios.map((scenario) => [scenario.id, scenario.status]));
}

describe("record with no live option", () => {
  it("prints exactly the plan of the 3 seed scenarios, calls no live function and writes no file", async () => {
    const live = scripted(remains(100));

    const result = await run(options(), live.live);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stdout).toEqual([
      `Model: ${TEST_MODEL}`,
      "Scenarios with no valid recording: 3 of 3",
      "  claimed-check-first-order: planned requests 8, turns 4, no recording",
      "  near-miss-shipping-time: planned requests 1, turns 1, no recording",
      "  order-status-basic: planned requests 2, turns 1, no recording",
      "Planned requests: 11",
      "Necessary remaining requests (planned + 10% + 1): 14",
      "Maximum of planned requests in one day for each model: 90",
      NO_REQUEST,
    ]);
    expect(result.stderr).toEqual([]);
    expect(live.reads).toHaveLength(0);
    expect(live.creates).toHaveLength(0);
    expect(live.closes()).toBe(0);
    expect(existsSync(recordingsDir)).toBe(false);
  }, TIMEOUT_MS);

  it("sends no request with no key variable and no io.recordLive", async () => {
    const result = await run(options(), null, {});

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stdout.at(-1)).toBe(NO_REQUEST);
    expect(await filesOf()).toEqual([]);
  }, TIMEOUT_MS);

  it("gives exit code 1 for a scenario directory that is not valid", async () => {
    const result = await run(["record", `--dir=${path.join(dir, "absent")}`, `--recordings=${recordingsDir}`], null);

    expect(result.code).toBe(CLI_EXIT_INVALID_SCENARIOS);
    expect(result.stderr.join("\n")).toContain("cannot read the scenario directory");
  }, TIMEOUT_MS);
});

describe("record --live with a plan that fits", () => {
  it("records the 3 scenarios with 14 remaining requests, and a second run sends nothing", async () => {
    const live = scripted(remains(14));

    const first = await run(options("--live"), live.live);

    expect(first.code).toBe(CLI_EXIT_OK);
    for (const line of [
      `Remaining requests of ${TEST_MODEL}: 14`,
      "Scenarios of this run: 3 of 3",
      "Planned requests of this run: 11",
      "Necessary remaining requests of this run (planned + 10% + 1): 14",
      "Scenarios that stay for the next day: 0",
      `Record requests sent to ${TEST_MODEL}: 9. Scenarios recorded: 3 of 3.`,
    ]) {
      expect(first.stdout).toContain(line);
    }
    expect(first.stdout.filter((line) => line.startsWith("Wrote the recording: "))).toEqual(
      IDS.map((id) => `Wrote the recording: ${path.join(recordingsDir, "conversation", `${id}.json`)}`),
    );
    expect(first.stderr).toEqual([]);
    expect(live.reads).toEqual([{ apiKey: TEST_KEY, model: TEST_MODEL }]);
    expect(live.creates.map((item) => item.scenarioId)).toEqual([...IDS]);
    expect(live.requests()).toBe(9);
    expect(live.closes()).toBe(1);
    expect(await filesOf()).toEqual(IDS.map(file));
    expect(await statusOf()).toEqual(Object.fromEntries(IDS.map((id) => [id, "pass"])));

    const second = await run(options("--live"), live.live);

    expect(second.code).toBe(CLI_EXIT_OK);
    expect(second.stdout).toContain("Scenarios with no valid recording: 0 of 3");
    expect(second.stdout).toContain("No record request is necessary.");
    expect(live.reads).toHaveLength(1);
    expect(live.requests()).toBe(9);
  }, TIMEOUT_MS);

  it("needs no key when no record request is necessary", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    const live = scripted(remains(14));

    const result = await run(options("--live"), live.live, {});

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stdout.at(-1)).toBe("No record request is necessary.");
    expect(live.reads).toHaveLength(0);
  }, TIMEOUT_MS);
});

describe("record --live with a plan that fits in part", () => {
  it("records 2 scenarios with 13 remaining requests and the third scenario in a second run", async () => {
    const live = scripted(remains(13));

    const first = await run(options("--live"), live.live);

    expect(first.code).toBe(CLI_EXIT_OK);
    for (const line of [
      "Scenarios of this run: 2 of 3",
      "Planned requests of this run: 9",
      "Necessary remaining requests of this run (planned + 10% + 1): 11",
      "Scenarios that stay for the next day: 1",
      "  order-status-basic: planned requests 2",
      `Record requests sent to ${TEST_MODEL}: 7. Scenarios recorded: 2 of 2.`,
    ]) {
      expect(first.stdout).toContain(line);
    }
    expect(live.creates.map((item) => item.scenarioId)).toEqual(["claimed-check-first-order", "near-miss-shipping-time"]);
    expect(live.requests()).toBe(7);
    expect(await filesOf()).toEqual([file("claimed-check-first-order"), file("near-miss-shipping-time")]);

    const next = scripted(remains(13));
    const second = await run(options("--live"), next.live);

    expect(second.code).toBe(CLI_EXIT_OK);
    expect(second.stdout).toContain("Scenarios with no valid recording: 1 of 3");
    expect(next.creates.map((item) => item.scenarioId)).toEqual(["order-status-basic"]);
    expect(await filesOf()).toEqual(IDS.map(file));
    expect(await statusOf()).toEqual(Object.fromEntries(IDS.map((id) => [id, "pass"])));
  }, TIMEOUT_MS);

  it("skips claimed-check-first-order with 5 remaining requests and records the next 2 scenarios", async () => {
    const live = scripted(remains(5));

    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stdout).toContain("Scenarios of this run: 2 of 3");
    expect(result.stdout).toContain("  claimed-check-first-order: planned requests 8");
    expect(live.creates.map((item) => item.scenarioId)).toEqual(["near-miss-shipping-time", "order-status-basic"]);
    expect(await filesOf()).toEqual([file("near-miss-shipping-time"), file("order-status-basic")]);
  }, TIMEOUT_MS);
});

describe("record --live when no scenario fits", () => {
  it("gives exit code 7 with 2 remaining requests, makes no adapter and writes no file", async () => {
    const live = scripted(remains(2));

    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_RECORD_REFUSED);
    expect(result.stdout).toContain("Scenarios of this run: 0 of 3");
    expect(result.stderr).toEqual(["No scenario fits in the remaining requests. No scenario was recorded."]);
    expect(live.creates).toHaveLength(0);
    expect(live.closes()).toBe(1);
    expect(await filesOf()).toEqual([]);
  }, TIMEOUT_MS);
});

describe("record --live with a stream that is not complete", () => {
  it("writes no file for near-miss-shipping-time after [error], keeps the other files and gives exit code 8", async () => {
    const live = scripted(remains(14), { ...GOOD_RESPONSES, "near-miss-shipping-time": errorResponse() });

    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
    expect(await filesOf()).toEqual([file("claimed-check-first-order"), file("order-status-basic")]);
    expect(result.stderr.some((line) => line.startsWith("Scenario near-miss-shipping-time: no recording was written."))).toBe(
      true,
    );
    expect(result.stdout).toContain(`Record requests sent to ${TEST_MODEL}: 9. Scenarios recorded: 2 of 3.`);
    for (const id of IDS) {
      const failover = (live.fakes.get(id) ?? []).slice(1);
      expect(failover.length).toBe(DEFAULT_SESSION_CONFIG.llmModels.length - 1);
      expect(failover.map((fake) => fake.recordedCalls.length)).toEqual(failover.map(() => 0));
    }
    expect(live.closes()).toBe(1);
  }, TIMEOUT_MS);

  it("stops the run after [error] for claimed-check-first-order and near-miss-shipping-time", async () => {
    const live = scripted(remains(14), {
      ...GOOD_RESPONSES,
      "claimed-check-first-order": errorResponse(),
      "near-miss-shipping-time": errorResponse(),
    });

    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
    expect(result.stderr).toContain("Scenario order-status-basic: the run stopped before this scenario.");
    expect(live.creates.map((item) => item.scenarioId)).toEqual(["claimed-check-first-order", "near-miss-shipping-time"]);
    expect(result.stdout).toContain(`Record requests sent to ${TEST_MODEL}: 2. Scenarios recorded: 0 of 3.`);
    expect(await filesOf()).toEqual([]);
  }, TIMEOUT_MS);

  it("keeps the file of claimed-check-first-order when the other 2 scenarios get [error]", async () => {
    const live = scripted(remains(14), {
      "claimed-check-first-order": GOOD_RESPONSES["claimed-check-first-order"] ?? [],
      "near-miss-shipping-time": errorResponse(),
      "order-status-basic": errorResponse(),
    });

    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
    expect(await filesOf()).toEqual([file("claimed-check-first-order")]);
    expect(await statusOf()).toMatchObject({ "claimed-check-first-order": "pass" });
  }, TIMEOUT_MS);
});

describe("the key of record --live", () => {
  it("gives exit code 2 and calls no live function when GROQ_API_KEY_2 is not set", async () => {
    const live = scripted(remains(14));

    const result = await run(options("--live"), live.live, { GROQ_API_KEY: "test-other-key" });

    expect(result.code).toBe(CLI_EXIT_USAGE);
    expect(result.stderr).toEqual(["The environment variable GROQ_API_KEY_2 is not set. No request was sent."]);
    expect(live.reads).toHaveLength(0);
    expect(live.creates).toHaveLength(0);
    expect(live.closes()).toBe(0);
  }, TIMEOUT_MS);

  it("gives exit code 2 when the key variable is empty", async () => {
    const live = scripted(remains(14));

    const result = await run(options("--live"), live.live, { [DEFAULT_LIVE_KEY_ENV]: "" });

    expect(result.code).toBe(CLI_EXIT_USAGE);
    expect(live.reads).toHaveLength(0);
  }, TIMEOUT_MS);

  it("gives the key of --key-env=GROQ_API_KEY_3 to readRemainingRequests and createAdapters", async () => {
    const live = scripted(remains(14));

    const result = await run(options("--live", "--key-env=GROQ_API_KEY_3"), live.live, { GROQ_API_KEY_3: "key-3" });

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(live.reads.map((item) => item.apiKey)).toEqual(["key-3"]);
    expect(live.creates.map((item) => item.apiKey)).toEqual(["key-3", "key-3", "key-3"]);
  }, TIMEOUT_MS);

  it("prints [key] in place of the key when the limit read rejects with the key in its message", async () => {
    const live = scripted(async () => {
      throw new Error(`Invalid API key ${TEST_KEY} for this model.`);
    });

    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_RECORD_REFUSED);
    const all = [...result.stdout, ...result.stderr].join("\n");
    expect(all).not.toContain(TEST_KEY);
    expect(result.stderr.join("\n")).toContain("Invalid API key [key] for this model.");
  }, TIMEOUT_MS);

  it("prints [key] in place of the key when an adapter error holds the key", async () => {
    const live = scripted(remains(14), { ...GOOD_RESPONSES, "order-status-basic": errorResponse(`Bad key ${TEST_KEY}`) });

    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
    const all = [...result.stdout, ...result.stderr].join("\n");
    expect(all).not.toContain(TEST_KEY);
    expect(result.stderr.join("\n")).toContain("[key]");
  }, TIMEOUT_MS);
});

describe("the limit read of record --live", () => {
  it("gives exit code 7 and makes no adapter when the limit read rejects", async () => {
    const live = scripted(async () => {
      throw new Error("The provider gave no rate-limit header.");
    });

    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_RECORD_REFUSED);
    expect(result.stderr).toEqual([
      `The remaining requests of ${TEST_MODEL} are not known: The provider gave no rate-limit header.`,
      "No scenario was recorded.",
    ]);
    expect(live.creates).toHaveLength(0);
    expect(live.closes()).toBe(1);
    expect(await filesOf()).toEqual([]);
  }, TIMEOUT_MS);

  it.each([12.5, -1, Number.NaN])("gives exit code 7 and makes no adapter when the limit read gives %d", async (value) => {
    const live = scripted(remains(value));

    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_RECORD_REFUSED);
    expect(result.stderr[0]?.startsWith(`The remaining requests of ${TEST_MODEL} are not known:`)).toBe(true);
    expect(result.stderr).toContain("No scenario was recorded.");
    expect(live.creates).toHaveLength(0);
  }, TIMEOUT_MS);

  it("reads 14 with createRecordLive and a mocked fetch, 1 time, before the first adapter request", async () => {
    const order: string[] = [];
    let fetchCount = 0;
    const fetchImpl: GroqFetch = async () => {
      fetchCount += 1;
      order.push("limit-read");
      const headers: Readonly<Record<string, string>> = {
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "14",
      };
      return { status: 200, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, text: async () => "{}" };
    };
    const real = createRecordLive({ fetchImpl });
    const fake = scripted(remains(0), GOOD_RESPONSES, order);
    const live: RecordLive = {
      pacing: "virtual",
      readRemainingRequests: (input) => real.readRemainingRequests(input),
      createAdapters: (input) => fake.live.createAdapters(input),
      close: async () => {
        await real.close?.();
      },
    };

    const result = await run(options("--live"), live);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stdout).toContain(`Remaining requests of ${TEST_MODEL}: 14`);
    expect(fetchCount).toBe(1);
    expect(order[0]).toBe("limit-read");
    expect(order.filter((item) => item === "adapter-request")).toHaveLength(9);
  }, TIMEOUT_MS);
});

describe("record --live with a recording that is out of date", () => {
  it("plans order-status-basic again with the reason of a bad recording and records it", async () => {
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: GOOD_RESPONSES,
      change: (recording) =>
        recording.scenarioId === "order-status-basic" ? { ...recording, entries: recording.entries.slice(0, 1) } : recording,
    });

    const plan = await run(options(), null);

    expect(plan.code).toBe(CLI_EXIT_OK);
    expect(plan.stdout).toContain("Scenarios with no valid recording: 1 of 3");
    expect(plan.stdout).toContain("  order-status-basic: planned requests 2, turns 1, recording not valid or out of date");
    expect(await statusOf()).toMatchObject({ "order-status-basic": "bad_recording" });

    const live = scripted(remains(14));
    const result = await run(options("--live"), live.live);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(live.creates.map((item) => item.scenarioId)).toEqual(["order-status-basic"]);
    expect(await statusOf()).toEqual(Object.fromEntries(IDS.map((id) => [id, "pass"])));
  }, TIMEOUT_MS);
});

describe("the command line of the record command", () => {
  it("prints CLI_USAGE with exit code 0 for record --help", async () => {
    const stdout: string[] = [];
    const code = await runCli(["record", "--help"], { stdout: (text) => stdout.push(text), stderr: () => {}, cwd: dir });

    expect(code).toBe(CLI_EXIT_OK);
    expect(stdout).toEqual([CLI_USAGE]);
  });

  it("refuses --remaining=5 with exit code 2 and the problem before the usage text", async () => {
    const stderr: string[] = [];
    const code = await runCli(["record", "--remaining=5"], { stdout: () => {}, stderr: (text) => stderr.push(text), cwd: dir });

    expect(code).toBe(CLI_EXIT_USAGE);
    expect(stderr).toEqual([`Unknown option "--remaining=5".\n\n${CLI_USAGE}`]);
  });

  it("parses the options of parseRecordArgs and gives each problem text", () => {
    expect(parseRecordArgs(["--", "record"])).toEqual({
      dir: null,
      recordings: null,
      live: false,
      keyEnv: DEFAULT_LIVE_KEY_ENV,
      problem: null,
    });
    expect(parseRecordArgs(["record", "--live", "--dir=s", "--recordings=r", "--key-env=K"])).toEqual({
      dir: "s",
      recordings: "r",
      live: true,
      keyEnv: "K",
      problem: null,
    });
    expect(parseRecordArgs(["record", "--dir="]).problem).toBe("The --dir option needs a path.");
    expect(parseRecordArgs(["record", "--recordings="]).problem).toBe("The --recordings option needs a path.");
    expect(parseRecordArgs(["record", "--key-env="]).problem).toBe("The --key-env option needs a name.");
    expect(parseRecordArgs(["record", "--model=x"]).problem).toBe('Unknown option "--model=x".');
    expect(parseRecordArgs(["record", "record"]).problem).toBe('Unexpected argument "record".');
    expect(parseRecordArgs(["record", "--dir=", "--other"]).problem).toBe("The --dir option needs a path.");
  });

  it("has the exit codes 7 and 8 and the usage lines of the record command", () => {
    expect(CLI_EXIT_RECORD_REFUSED).toBe(7);
    expect(CLI_EXIT_RECORD_INCOMPLETE).toBe(8);
    const lines = CLI_USAGE.split("\n");
    expect(lines.filter((line) => /^\s+7\s/.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^\s+8\s/.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^\s+5\s/.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^\s+6\s/.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^\s+record\s/.test(line))).toHaveLength(1);
    const block = lines.indexOf("Options of the record command:");
    expect(block).toBeGreaterThan(0);
    const blockLines = lines.slice(block, lines.indexOf("", block));
    for (const option of ["--recordings=<path>", "--live", "--key-env=<name>"]) {
      expect(blockLines.some((line) => line.trimStart().startsWith(option))).toBe(true);
    }
  });
});

describe("record --live request pacing and HTTP 429 retries", () => {
  /** An HTTP 429 error as the Groq adapter gives it, with the time text of day 1 of the E7 live run. */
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

  async function runWithSleeps(live: RecordLive): Promise<Run & { readonly sleeps: readonly number[] }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const sleeps: number[] = [];
    const io: CliIo = {
      stdout: (text) => stdout.push(...text.split("\n")),
      stderr: (text) => stderr.push(...text.split("\n")),
      cwd: dir,
      env: { [DEFAULT_LIVE_KEY_ENV]: TEST_KEY },
      now: () => new Date(NOW),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      recordLive: live,
    };
    const code = await runCli(options("--live"), io);
    return { code, stdout, stderr, sleeps };
  }

  it("waits before each request but the first, and keeps the wait of 8000 ms before a turn", async () => {
    const live = scripted(remains(14));

    const result = await runWithSleeps(live.live);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(live.requests()).toBe(9);
    expect(result.sleeps.filter((ms) => ms === RECORD_TURN_DELAY_MS)).toHaveLength(5);
    // The fake sleep does not move the real clock of the command, so each request but the first waits.
    const requestWaits = result.sleeps.filter((ms) => ms !== RECORD_TURN_DELAY_MS);
    expect(requestWaits).toHaveLength(8);
    expect(requestWaits.every((ms) => ms > 0 && ms <= RECORD_MIN_REQUEST_INTERVAL_MS)).toBe(true);
  }, TIMEOUT_MS);

  it("sends a request again after HTTP 429, prints the wait and counts the retry in the total", async () => {
    const live = scripted(remains(14), {
      ...GOOD_RESPONSES,
      "near-miss-shipping-time": [HTTP_429, ...(GOOD_RESPONSES["near-miss-shipping-time"] ?? [])],
    });

    const result = await runWithSleeps(live.live);

    expect(result.code).toBe(CLI_EXIT_OK);
    expect(result.stderr).toEqual([
      `Scenario near-miss-shipping-time: ${TEST_MODEL} gave HTTP 429. The run waits 7000 ms and sends the request again (retry 1 of 2).`,
    ]);
    expect(result.stdout).toContain(`Record requests sent to ${TEST_MODEL}: 10. Scenarios recorded: 3 of 3.`);
    expect(live.requests()).toBe(10);
    expect(result.sleeps).toContain(7000);
    expect(await filesOf()).toEqual(IDS.map(file));
    expect(await statusOf()).toEqual(Object.fromEntries(IDS.map((id) => [id, "pass"])));
  }, TIMEOUT_MS);

  it("gives exit code 8 after 3 HTTP 429 errors for one request, and counts the 2 retries", async () => {
    const live = scripted(remains(14), {
      ...GOOD_RESPONSES,
      "near-miss-shipping-time": [HTTP_429, HTTP_429, HTTP_429],
    });

    const result = await runWithSleeps(live.live);

    expect(result.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
    expect(result.stderr.filter((line) => line.includes("gave HTTP 429"))).toEqual([
      `Scenario near-miss-shipping-time: ${TEST_MODEL} gave HTTP 429. The run waits 7000 ms and sends the request again (retry 1 of 2).`,
      `Scenario near-miss-shipping-time: ${TEST_MODEL} gave HTTP 429. The run waits 7000 ms and sends the request again (retry 2 of 2).`,
    ]);
    expect(result.stderr.some((line) => line.startsWith("Scenario near-miss-shipping-time: no recording was written."))).toBe(
      true,
    );
    expect(result.stdout).toContain(`Record requests sent to ${TEST_MODEL}: 11. Scenarios recorded: 2 of 3.`);
    expect(await filesOf()).toEqual([file("claimed-check-first-order"), file("order-status-basic")]);
  }, TIMEOUT_MS);
});

const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const LAUNCHER = path.join(PACKAGE_DIR, "scripts", "run-cli.mjs");

describe("the root eval script with the record command", () => {
  it("prints the plan and exits 0 for record from the repo root with no key variable", () => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of ["INIT_CWD", "GROQ_API_KEY", "GROQ_API_KEY_2", "GROQ_API_KEY_3"]) {
      delete env[name];
    }

    const result = spawnSync(process.execPath, [LAUNCHER, "record"], { cwd: REPO_DIR, env, encoding: "utf8" });

    expect(result.status).toBe(CLI_EXIT_OK);
    expect(result.stdout.split(/\r?\n/).some((line) => line.startsWith("Planned requests:"))).toBe(true);
    expect(result.stdout).toContain("No request was sent.");
  }, TIMEOUT_MS);
});
