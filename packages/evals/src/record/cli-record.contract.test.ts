import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import type { GroqFetch, GroqHttpResponse } from "@amadeus/server/src/adapters/llm/groq.js";
import { AdapterError, type LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LIVE_KEY_ENV, type RecordLive } from "../cli-shared.js";
import {
  CLI_EXIT_OK,
  CLI_EXIT_RECORD_INCOMPLETE,
  CLI_EXIT_RECORD_REFUSED,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  runCli,
} from "../cli.js";
import { runSuite } from "../report/run-suite.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir, TEST_MODEL } from "../report/testing.js";
import { parseRecordArgs } from "./cli-record.js";
import { createRecordLive } from "./live.js";

/**
 * Contract of the record command: `pnpm eval record` with no live option, and `record --live` with a
 * scripted `io.recordLive`. No test sends a request to a provider, and no test needs a key.
 */

const NOW = "2026-12-24T10:00:00.000Z";
const TIMEOUT_MS = 60_000;
const KEY = "fake-test-key-two";
const SEED_IDS = ["claimed-check-first-order", "near-miss-shipping-time", "order-status-basic"];
const NO_REQUEST = "No request was sent. A live run needs the option --live.";
const STACK_LINE = /^\s+at .+:\d+:\d+\)?$/;

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

function rateLimit(message = "HTTP 429"): readonly ScriptedLlmResponse[] {
  return [{ kind: "error", error: new AdapterError({ stage: "llm", code: "llm_stream_error", message, retryable: true }) }];
}

/** A scripted RecordLive. It keeps each call, and the number of requests that got to its adapters. */
interface ScriptedLive {
  readonly live: RecordLive;
  readonly reads: { readonly apiKey: string; readonly model: string }[];
  readonly creates: { readonly apiKey: string; readonly scenarioId: string }[];
  readonly adapters: Map<string, FakeLlmAdapter[]>;
  readonly events: string[];
  readonly requests: () => number;
  readonly closes: () => number;
}

function scriptedLive(
  remaining: () => Promise<number>,
  responses: Readonly<Record<string, readonly ScriptedLlmResponse[]>>,
  events: string[] = [],
): ScriptedLive {
  const reads: { readonly apiKey: string; readonly model: string }[] = [];
  const creates: { readonly apiKey: string; readonly scenarioId: string }[] = [];
  const adapters = new Map<string, FakeLlmAdapter[]>();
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
      adapters.set(input.scenarioId, list);
      return list.map(
        (adapter): LlmAdapter => ({
          name: adapter.name,
          model: adapter.model,
          stream: (...args: Parameters<FakeLlmAdapter["stream"]>) => {
            requests += 1;
            events.push("request");
            return adapter.stream(...args);
          },
        }),
      );
    },
    close: async () => {
      closes += 1;
    },
  };
  return { live, reads, creates, adapters, events, requests: () => requests, closes: () => closes };
}

function remainingOf(value: number): () => Promise<number> {
  return async () => value;
}

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

let tempDir: string;
let scenariosDir: string;
let recordingsDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "cli-record-contract-"));
  scenariosDir = await copySeedScenarios(path.join(tempDir, "scenarios"));
  recordingsDir = path.join(tempDir, "recordings");
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function paths(): string[] {
  return [`--dir=${scenariosDir}`, `--recordings=${recordingsDir}`];
}

async function cli(
  argv: readonly string[],
  live: ScriptedLive | null,
  env: Readonly<Record<string, string | undefined>> = { [DEFAULT_LIVE_KEY_ENV]: KEY },
): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    cwd: tempDir,
    env,
    now: () => new Date(NOW),
    sleep: async () => {},
    ...(live === null ? {} : { recordLive: live.live }),
  };
  const code = await runCli(argv, io);
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

function linesOf(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

async function recordingFiles(): Promise<string[]> {
  if (!existsSync(recordingsDir)) {
    return [];
  }
  const entries = await readdir(recordingsDir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(recordingsDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

function fileOf(id: string): string {
  return `conversation/${id}.json`;
}

async function statuses(): Promise<string[][]> {
  const suite = await runSuite({ scenariosDir, recordingsDir });
  return suite.scenarios.map((scenario) => [scenario.id, scenario.status]);
}

function expectNoStackTrace(run: CliRun): void {
  expect(linesOf(`${run.stdout}\n${run.stderr}`).filter((line) => STACK_LINE.test(line))).toEqual([]);
}

describe("record with no live option", () => {
  it("prints the plan of the 3 seed scenarios and sends no request", async () => {
      const live = scriptedLive(remainingOf(100), GOOD_RESPONSES);

      const run = await cli(["record", ...paths()], live);

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(linesOf(run.stdout)).toEqual([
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
      expect(live.reads).toEqual([]);
      expect(live.creates).toEqual([]);
      expect(await recordingFiles()).toEqual([]);
      expect(existsSync(recordingsDir)).toBe(false);
    }, TIMEOUT_MS);

  it("accepts --key-env with no live option and sends no request", async () => {
      const live = scriptedLive(remainingOf(100), GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--key-env=OTHER_KEY_NAME"], live, { OTHER_KEY_NAME: KEY });

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(linesOf(run.stdout)).toContain(NO_REQUEST);
      expect(live.reads).toEqual([]);
      expect(live.creates).toEqual([]);
    }, TIMEOUT_MS);
});

describe("record --live", () => {
  it("records all 3 scenarios when 14 requests remain, and sends nothing in a second run", async () => {
      const live = scriptedLive(remainingOf(14), GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_OK);
      const lines = linesOf(run.stdout);
      for (const line of [
        `Remaining requests of ${TEST_MODEL}: 14`,
        "Scenarios of this run: 3 of 3",
        "Planned requests of this run: 11",
        "Necessary remaining requests of this run (planned + 10% + 1): 14",
        "Scenarios that stay for the next day: 0",
        `Record requests sent to ${TEST_MODEL}: 9. Scenarios recorded: 3 of 3.`,
      ]) {
        expect(lines).toContain(line);
      }
      expect(lines.filter((line) => line.startsWith("Wrote the recording: "))).toHaveLength(3);
      expect(live.reads.map((item) => [item.apiKey, item.model])).toEqual([[KEY, TEST_MODEL]]);
      expect(live.creates.map((item) => item.scenarioId)).toEqual(SEED_IDS);
      expect(live.requests()).toBe(9);
      expect(await recordingFiles()).toEqual(SEED_IDS.map(fileOf));
      expect(await statuses()).toEqual(SEED_IDS.map((id) => [id, "pass"]));

      const second = await cli(["record", ...paths(), "--live"], live);

      expect(second.code).toBe(CLI_EXIT_OK);
      expect(linesOf(second.stdout)).toContain("Scenarios with no valid recording: 0 of 3");
      expect(linesOf(second.stdout)).toContain("No record request is necessary.");
      expect(live.reads).toHaveLength(1);
      expect(live.requests()).toBe(9);
    }, TIMEOUT_MS);

  it("records the scenarios that fit in 13 remaining requests, and the rest in a second run", async () => {
      const live = scriptedLive(remainingOf(13), GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_OK);
      const lines = linesOf(run.stdout);
      for (const line of [
        "Scenarios of this run: 2 of 3",
        "Planned requests of this run: 9",
        "Necessary remaining requests of this run (planned + 10% + 1): 11",
        "Scenarios that stay for the next day: 1",
        "  order-status-basic: planned requests 2",
      ]) {
        expect(lines).toContain(line);
      }
      expect(live.creates.map((item) => item.scenarioId)).toEqual(["claimed-check-first-order", "near-miss-shipping-time"]);
      expect(live.requests()).toBe(7);
      expect(await recordingFiles()).toEqual([fileOf("claimed-check-first-order"), fileOf("near-miss-shipping-time")]);

      const second = await cli(["record", ...paths(), "--live"], scriptedLive(remainingOf(13), GOOD_RESPONSES));

      expect(second.code).toBe(CLI_EXIT_OK);
      expect(await recordingFiles()).toEqual(SEED_IDS.map(fileOf));
      expect(await statuses()).toEqual(SEED_IDS.map((id) => [id, "pass"]));
    }, TIMEOUT_MS);

  it("skips a scenario that does not fit in 5 remaining requests and records the next scenarios", async () => {
      const live = scriptedLive(remainingOf(5), GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(linesOf(run.stdout)).toContain("  claimed-check-first-order: planned requests 8");
      expect(await recordingFiles()).toEqual([fileOf("near-miss-shipping-time"), fileOf("order-status-basic")]);
    }, TIMEOUT_MS);

  it("refuses with exit code 7 when no scenario fits in 2 remaining requests", async () => {
      const live = scriptedLive(remainingOf(2), GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_RECORD_REFUSED);
      expect(run.stderr).toContain("No scenario fits in the remaining requests. No scenario was recorded.");
      expect(live.creates).toEqual([]);
      expect(await recordingFiles()).toEqual([]);
      expectNoStackTrace(run);
    }, TIMEOUT_MS);

  it("never records a scenario with more than 90 planned requests, and names it", async () => {
      const turns = Array.from({ length: 46 }, () => ({
        user: "Where is my order 1042?",
        checks: [{ type: "tool_call", name: "get_order_status" }],
      }));
      await mkdir(path.join(tempDir, "big", "conversation"), { recursive: true });
      await writeFile(
        path.join(tempDir, "big", "conversation", "big-plan-scenario.json"),
        JSON.stringify({ version: 1, id: "big-plan-scenario", title: "A plan of 92 requests", tags: ["test"], turns }),
      );
      const live = scriptedLive(remainingOf(1000), {});

      const run = await cli(["record", `--dir=${path.join(tempDir, "big")}`, `--recordings=${recordingsDir}`, "--live"], live);

      expect(run.code).toBe(CLI_EXIT_RECORD_REFUSED);
      expect(linesOf(run.stdout)).toContain("  big-plan-scenario: planned requests 92, turns 46, no recording");
      expect(linesOf(run.stdout)).toContain("  big-plan-scenario: planned requests 92");
      expect(live.creates).toEqual([]);
      expect(await recordingFiles()).toEqual([]);
    }, TIMEOUT_MS);
});

describe("record --live with a stream that is not complete", () => {
  it("writes no file for the scenario, keeps the other recordings and gives exit code 8", async () => {
      const live = scriptedLive(remainingOf(14), { ...GOOD_RESPONSES, "near-miss-shipping-time": rateLimit() });

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
      expect(await recordingFiles()).toEqual([fileOf("claimed-check-first-order"), fileOf("order-status-basic")]);
      expect(
        linesOf(run.stderr).some((line) => line.startsWith("Scenario near-miss-shipping-time: no recording was written.")),
      ).toBe(true);
      expect(linesOf(run.stdout)).toContain(`Record requests sent to ${TEST_MODEL}: 9. Scenarios recorded: 2 of 3.`);
      for (const id of SEED_IDS) {
        const failover = (live.adapters.get(id) ?? []).slice(1);
        expect(failover.map((adapter) => adapter.recordedCalls.length)).toEqual([0, 0, 0]);
      }
      expectNoStackTrace(run);
    }, TIMEOUT_MS);

  it("stops after 2 incomplete scenarios in sequence", async () => {
      const live = scriptedLive(remainingOf(14), {
        ...GOOD_RESPONSES,
        "claimed-check-first-order": rateLimit(),
        "near-miss-shipping-time": rateLimit(),
      });

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
      expect(linesOf(run.stderr)).toContain("Scenario order-status-basic: the run stopped before this scenario.");
      expect(live.creates.map((item) => item.scenarioId)).toEqual(["claimed-check-first-order", "near-miss-shipping-time"]);
      expect(await recordingFiles()).toEqual([]);
      expectNoStackTrace(run);
    }, TIMEOUT_MS);

  it("keeps the complete recording of a run that stops early", async () => {
      const live = scriptedLive(remainingOf(14), {
        "claimed-check-first-order": GOOD_RESPONSES["claimed-check-first-order"] ?? [],
        "near-miss-shipping-time": rateLimit(),
        "order-status-basic": rateLimit(),
      });

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
      expect(await recordingFiles()).toEqual([fileOf("claimed-check-first-order")]);
    }, TIMEOUT_MS);
});

describe("the key of a live run", () => {
  it("gives exit code 2 and sends no request when the key variable is not set", async () => {
      const live = scriptedLive(remainingOf(14), GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--live"], live, { GROQ_API_KEY: "fake-alias-one", GROQ_API_KEY_3: KEY });

      expect(run.code).toBe(CLI_EXIT_USAGE);
      expect(run.stderr).toContain("The environment variable GROQ_API_KEY_2 is not set. No request was sent.");
      expect(live.reads).toEqual([]);
      expect(live.creates).toEqual([]);
      expect(await recordingFiles()).toEqual([]);
    }, TIMEOUT_MS);

  it("uses the variable that --key-env names", async () => {
      const live = scriptedLive(remainingOf(14), GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--live", "--key-env=GROQ_API_KEY_3"], live, { GROQ_API_KEY_3: "key-3" });

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(live.reads.map((item) => item.apiKey)).toEqual(["key-3"]);
      expect(new Set(live.creates.map((item) => item.apiKey))).toEqual(new Set(["key-3"]));
    }, TIMEOUT_MS);

  it("prints no key when the limit read fails with a message that holds the key", async () => {
      const live = scriptedLive(async () => {
        throw new Error(`The provider refused the key ${KEY}.`);
      }, GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_RECORD_REFUSED);
      expect(`${run.stdout}\n${run.stderr}`).not.toContain(KEY);
      expect(run.stderr).toContain("[key]");
    }, TIMEOUT_MS);

  it("prints no key when an adapter gives an error with a message that holds the key", async () => {
      const live = scriptedLive(remainingOf(14), {
        ...GOOD_RESPONSES,
        "near-miss-shipping-time": rateLimit(`HTTP 429 for the key ${KEY}`),
      });

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_RECORD_INCOMPLETE);
      expect(`${run.stdout}\n${run.stderr}`).not.toContain(KEY);
      expect(run.stderr).toContain("[key]");
    }, TIMEOUT_MS);
});

describe("the limit read of a live run", () => {
  it("refuses with exit code 7 and records nothing when the limit read rejects", async () => {
      const live = scriptedLive(async () => {
        throw new Error("No rate-limit header.");
      }, GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_RECORD_REFUSED);
      expect(run.stderr.startsWith(`The remaining requests of ${TEST_MODEL} are not known:`)).toBe(true);
      expect(run.stderr).toContain("No scenario was recorded.");
      expect(live.creates).toEqual([]);
      expect(await recordingFiles()).toEqual([]);
      expectNoStackTrace(run);
    }, TIMEOUT_MS);

  it.each([12.5, -1])("refuses with exit code 7 when the limit read gives %d", async (value) => {
      const live = scriptedLive(remainingOf(value), GOOD_RESPONSES);

      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_RECORD_REFUSED);
      expect(live.creates).toEqual([]);
    }, TIMEOUT_MS);

  it("reads the remaining requests with the limit read of the Groq adapter before the first scenario request", async () => {
      const events: string[] = [];
      const fetchCalls: string[] = [];
      const fetchImpl: GroqFetch = async (url) => {
        fetchCalls.push(url);
        events.push("limit");
        const headers: Readonly<Record<string, string>> = {
          "x-ratelimit-limit-requests": "100",
          "x-ratelimit-remaining-requests": "14",
        };
        const response: GroqHttpResponse = {
          status: 200,
          headers: { get: (name) => headers[name.toLowerCase()] ?? null },
          text: async () => "{}",
        };
        return response;
      };
      const real = createRecordLive({ fetchImpl });
      const scripted = scriptedLive(remainingOf(0), GOOD_RESPONSES, events);
      const live: RecordLive = {
        pacing: "virtual",
        readRemainingRequests: (input) => real.readRemainingRequests(input),
        createAdapters: (input) => scripted.live.createAdapters(input),
        close: async () => {
          await real.close?.();
        },
      };

      const stdout: string[] = [];
      const code = await runCli(["record", ...paths(), "--live"], {
        stdout: (text) => stdout.push(text),
        stderr: () => {},
        cwd: tempDir,
        env: { [DEFAULT_LIVE_KEY_ENV]: KEY },
        now: () => new Date(NOW),
        sleep: async () => {},
        recordLive: live,
      });

      expect(code).toBe(CLI_EXIT_OK);
      expect(linesOf(stdout.join("\n"))).toContain(`Remaining requests of ${TEST_MODEL}: 14`);
      expect(fetchCalls).toHaveLength(1);
      expect(events[0]).toBe("limit");
      expect(events.filter((event) => event === "limit")).toHaveLength(1);
      expect(events.filter((event) => event === "request")).toHaveLength(9);
    }, TIMEOUT_MS);

  it("refuses with exit code 7 and sends no scenario request when the response has no rate-limit header", async () => {
      const fetchImpl: GroqFetch = async () => ({ status: 200, headers: { get: () => null }, text: async () => "{}" });
      const real = createRecordLive({ fetchImpl });
      const scripted = scriptedLive(remainingOf(0), GOOD_RESPONSES);
      const live: RecordLive = {
        pacing: "virtual",
        readRemainingRequests: (input) => real.readRemainingRequests(input),
        createAdapters: (input) => scripted.live.createAdapters(input),
        close: async () => {
          await real.close?.();
        },
      };

      const stderr: string[] = [];
      const code = await runCli(["record", ...paths(), "--live"], {
        stdout: () => {},
        stderr: (text) => stderr.push(text),
        cwd: tempDir,
        env: { [DEFAULT_LIVE_KEY_ENV]: KEY },
        recordLive: live,
      });

      expect(code).toBe(CLI_EXIT_RECORD_REFUSED);
      expect(stderr.join("\n")).toContain("No scenario was recorded.");
      expect(scripted.creates).toEqual([]);
      expect(scripted.requests()).toBe(0);
    }, TIMEOUT_MS);
});

describe("a recording that is out of date", () => {
  it("plans the scenario again and records it", async () => {
      await recordToDir({
        recordingsDir,
        scenariosDir,
        responses: GOOD_RESPONSES,
        change: (recording) =>
          recording.scenarioId === "order-status-basic" ? { ...recording, entries: recording.entries.slice(0, 1) } : recording,
      });

      const plan = await cli(["record", ...paths()], null);

      expect(plan.code).toBe(CLI_EXIT_OK);
      const planLines = linesOf(plan.stdout);
      expect(planLines).toContain("Scenarios with no valid recording: 1 of 3");
      expect(planLines.find((line) => line.startsWith("  order-status-basic: "))?.endsWith("recording not valid or out of date")).toBe(
        true,
      );

      const live = scriptedLive(remainingOf(14), GOOD_RESPONSES);
      const run = await cli(["record", ...paths(), "--live"], live);

      expect(run.code).toBe(CLI_EXIT_OK);
      expect(live.creates.map((item) => item.scenarioId)).toEqual(["order-status-basic"]);
      expect(await statuses()).toEqual(SEED_IDS.map((id) => [id, "pass"]));
    }, TIMEOUT_MS);
});

describe("the command line of the record command", () => {
  it("prints the usage text for record --help", async () => {
    const run = await cli(["record", "--help"], null);

    expect(run.code).toBe(CLI_EXIT_OK);
    expect(run.stdout).toBe(CLI_USAGE);
  });

  it("refuses the option --remaining", async () => {
    const run = await cli(["record", "--remaining=5"], null);

    expect(run.code).toBe(CLI_EXIT_USAGE);
    expect(run.stderr.startsWith('Unknown option "--remaining=5".')).toBe(true);
    expect(run.stderr).toContain(CLI_USAGE);
  });

  it("parses the options and gives the problem texts", () => {
    expect(parseRecordArgs(["--", "record"])).toEqual({
      dir: null,
      recordings: null,
      live: false,
      keyEnv: "GROQ_API_KEY_2",
      problem: null,
    });
    expect(DEFAULT_LIVE_KEY_ENV).toBe("GROQ_API_KEY_2");
    expect(parseRecordArgs(["record", "--dir=a", "--recordings=b", "--live", "--key-env=MY_KEY"])).toEqual({
      dir: "a",
      recordings: "b",
      live: true,
      keyEnv: "MY_KEY",
      problem: null,
    });
    expect(parseRecordArgs(["record", "--dir="]).problem).toBe("The --dir option needs a path.");
    expect(parseRecordArgs(["record", "--recordings="]).problem).toBe("The --recordings option needs a path.");
    expect(parseRecordArgs(["record", "--key-env="]).problem).toBe("The --key-env option needs a name.");
    expect(parseRecordArgs(["record", "--nothing"]).problem).toBe('Unknown option "--nothing".');
    expect(parseRecordArgs(["record", "extra"]).problem).toBe('Unexpected argument "extra".');
  });

  it("has the exit codes 7 and 8 and the usage lines of the record command", () => {
    expect(CLI_EXIT_RECORD_REFUSED).toBe(7);
    expect(CLI_EXIT_RECORD_INCOMPLETE).toBe(8);
    const lines = CLI_USAGE.split("\n");
    expect(lines.filter((line) => /^\s+7\s/.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^\s+8\s/.test(line))).toHaveLength(1);
    expect(lines.some((line) => /^\s+record\s/.test(line))).toBe(true);
    expect(lines).toContain("Options of the record command:");
    for (const option of ["--recordings=<path>", "--live", "--key-env=<name>"]) {
      expect(CLI_USAGE).toContain(option);
    }
  });
});

const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const LAUNCHER = path.join(PACKAGE_DIR, "scripts", "run-cli.mjs");

describe("the root eval script with the record command", () => {
  it("prints the plan and exits 0 for the record command with no option, from the repo root", () => {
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
