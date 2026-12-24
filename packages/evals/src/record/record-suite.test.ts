import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadScenarios, type LoadedScenario } from "../loader.js";
import { readRecording, recordingFileFor } from "../replay/recording-store.js";
import { runSuite } from "../report/run-suite.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "../report/testing.js";
import {
  RECORD_MAX_CONSECUTIVE_INCOMPLETE,
  RECORD_TURN_DELAY_MS,
  type RecordedScenario,
  recordSuite,
  type RecordSuiteOptions,
} from "./record-suite.js";
import { RECORD_MIN_REQUEST_INTERVAL_MS, RECORD_RATE_LIMIT_MAX_RETRIES } from "./request-pacing.js";

const RECORDED_AT = "2026-12-24T10:00:00.000Z";
const TIMEOUT_MS = 60_000;
const SEED_IDS = ["claimed-check-first-order", "near-miss-shipping-time", "order-status-basic"];

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

const RATE_LIMIT: readonly ScriptedLlmResponse[] = [
  {
    kind: "error",
    error: new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 429", retryable: true }),
  },
];

/** A factory of scripted adapters: one for each model of the default session config, responses only for index 0. */
interface Scripted {
  readonly createAdapters: RecordSuiteOptions["createAdapters"];
  /** The scenario ids of the calls of `createAdapters`, in sequence. */
  readonly created: string[];
  readonly adapters: Map<string, FakeLlmAdapter[]>;
}

function scripted(responses: Readonly<Record<string, readonly ScriptedLlmResponse[]>>): Scripted {
  const created: string[] = [];
  const adapters = new Map<string, FakeLlmAdapter[]>();
  return {
    created,
    adapters,
    createAdapters: (scenarioId) => {
      created.push(scenarioId);
      const list = DEFAULT_SESSION_CONFIG.llmModels.map(
        (entry, index) =>
          new FakeLlmAdapter({
            scheduler: NO_TIMER,
            defaultLatencyMs: 0,
            model: entry.model,
            responses: index === 0 ? (responses[scenarioId] ?? []) : [],
          }),
      );
      adapters.set(scenarioId, list);
      return list;
    },
  };
}

const noWait = async (): Promise<void> => {};

let tempDir: string;
let scenariosDir: string;
let recordingsDir: string;
let scenarios: readonly LoadedScenario[];

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "record-suite-"));
  scenariosDir = await copySeedScenarios(path.join(tempDir, "scenarios"));
  recordingsDir = path.join(tempDir, "recordings");
  scenarios = await loadScenarios(scenariosDir);
  expect(scenarios.map((entry) => entry.scenario.id)).toEqual(SEED_IDS);
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function fileOf(id: string): string {
  const found = scenarios.find((entry) => entry.scenario.id === id);
  if (found === undefined) {
    throw new Error(`Scenario ${id} not found`);
  }
  return recordingFileFor(found.file, recordingsDir);
}

/** All files below the recording directory, relative to it, with `/` separators. */
async function filesBelow(dir: string): Promise<string[]> {
  if (!existsSync(dir)) {
    return [];
  }
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

function statusesOf(results: readonly RecordedScenario[]): string[] {
  return results.map((result) => result.status);
}

describe("recordSuite", () => {
  it("has the default wait of 8000 ms and the default stop after 2 incomplete scenarios", () => {
    expect(RECORD_TURN_DELAY_MS).toBe(8000);
    expect(RECORD_MAX_CONSECUTIVE_INCOMPLETE).toBe(2);
  });

  it("records the 3 seed scenarios, writes 3 files that replay with the status pass, and waits before each turn but the first", async () => {
      const factory = scripted(GOOD_RESPONSES);
      const sleeps: number[] = [];

      const result = await recordSuite({
        scenarios,
        recordingsDir,
        createAdapters: factory.createAdapters,
        recordedAt: () => RECORDED_AT,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      expect(result.scenarios.map((item) => [item.id, item.file])).toEqual(
        scenarios.map((entry) => [entry.scenario.id, entry.file]),
      );
      expect(statusesOf(result.scenarios)).toEqual(["recorded", "recorded", "recorded"]);
      expect(result.scenarios.map((item) => item.requests)).toEqual([6, 1, 2]);
      expect(result.requests).toBe(9);
      expect(result.scenarios.map((item) => item.recordingFile)).toEqual(SEED_IDS.map(fileOf));
      expect(result.scenarios.map((item) => item.problems)).toEqual([[], [], []]);
      expect(await filesBelow(recordingsDir)).toEqual(SEED_IDS.map((id) => `conversation/${id}.json`));
      const suite = await runSuite({ scenariosDir, recordingsDir });
      expect(suite.scenarios.map((item) => [item.id, item.status])).toEqual(SEED_IDS.map((id) => [id, "pass"]));
      expect(sleeps).toEqual([8000, 8000, 8000, 8000, 8000]);
      expect(factory.created).toEqual(SEED_IDS);
    }, TIMEOUT_MS);

  it("calls no sleep when turnDelayMs is 0", async () => {
      const sleeps: number[] = [];

      const result = await recordSuite({
        scenarios,
        recordingsDir,
        createAdapters: scripted(GOOD_RESPONSES).createAdapters,
        recordedAt: () => RECORDED_AT,
        turnDelayMs: 0,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      expect(statusesOf(result.scenarios)).toEqual(["recorded", "recorded", "recorded"]);
      expect(sleeps).toEqual([]);
    }, TIMEOUT_MS);

  it("writes no file for a scenario with a stream that is not complete, and sends no failover request", async () => {
      const factory = scripted({ ...GOOD_RESPONSES, "near-miss-shipping-time": RATE_LIMIT });

      const result = await recordSuite({
        scenarios,
        recordingsDir,
        createAdapters: factory.createAdapters,
        recordedAt: () => RECORDED_AT,
        sleep: noWait,
      });

      expect(statusesOf(result.scenarios)).toEqual(["recorded", "incomplete", "recorded"]);
      const nearMiss = result.scenarios[1];
      expect(nearMiss?.recordingFile).toBeNull();
      expect(nearMiss?.requests).toBe(1);
      expect(nearMiss?.problems).toHaveLength(1);
      expect(nearMiss?.problems[0]?.startsWith("Request 1 (")).toBe(true);
      expect(existsSync(fileOf("near-miss-shipping-time"))).toBe(false);
      expect(existsSync(fileOf("claimed-check-first-order"))).toBe(true);
      expect(existsSync(fileOf("order-status-basic"))).toBe(true);
      expect(await filesBelow(recordingsDir)).toEqual([
        "conversation/claimed-check-first-order.json",
        "conversation/order-status-basic.json",
      ]);
      for (const id of SEED_IDS) {
        const failover = (factory.adapters.get(id) ?? []).slice(1);
        expect(failover.map((adapter) => adapter.recordedCalls.length)).toEqual([0, 0, 0]);
      }
    }, TIMEOUT_MS);

  it("keeps each byte of a recording file of an earlier run when its scenario is incomplete", async () => {
      await recordToDir({
        recordingsDir,
        scenariosDir,
        responses: { "near-miss-shipping-time": GOOD_RESPONSES["near-miss-shipping-time"] ?? [] },
      });
      const before = await readFile(fileOf("near-miss-shipping-time"));

      const result = await recordSuite({
        scenarios: scenarios.filter((entry) => entry.scenario.id === "near-miss-shipping-time"),
        recordingsDir,
        createAdapters: scripted({ "near-miss-shipping-time": RATE_LIMIT }).createAdapters,
        recordedAt: () => RECORDED_AT,
        sleep: noWait,
      });

      expect(statusesOf(result.scenarios)).toEqual(["incomplete"]);
      expect((await readFile(fileOf("near-miss-shipping-time"))).equals(before)).toBe(true);
    }, TIMEOUT_MS);

  it("starts no more scenarios after 2 incomplete scenarios in sequence", async () => {
      const factory = scripted({
        "claimed-check-first-order": RATE_LIMIT,
        "near-miss-shipping-time": RATE_LIMIT,
        "order-status-basic": GOOD_RESPONSES["order-status-basic"] ?? [],
      });

      const result = await recordSuite({
        scenarios,
        recordingsDir,
        createAdapters: factory.createAdapters,
        recordedAt: () => RECORDED_AT,
        sleep: noWait,
      });

      expect(statusesOf(result.scenarios)).toEqual(["incomplete", "incomplete", "not_started"]);
      expect(factory.created).toEqual(["claimed-check-first-order", "near-miss-shipping-time"]);
      expect(result.scenarios[2]).toEqual({
        id: "order-status-basic",
        file: "conversation/order-status-basic.json",
        status: "not_started",
        recordingFile: null,
        requests: 0,
        problems: [],
      });
      expect(await filesBelow(recordingsDir)).toEqual([]);
    }, TIMEOUT_MS);

  it("starts the third scenario when maxConsecutiveIncomplete is 3", async () => {
      const result = await recordSuite({
        scenarios,
        recordingsDir,
        createAdapters: scripted({
          "claimed-check-first-order": RATE_LIMIT,
          "near-miss-shipping-time": RATE_LIMIT,
          "order-status-basic": GOOD_RESPONSES["order-status-basic"] ?? [],
        }).createAdapters,
        recordedAt: () => RECORDED_AT,
        sleep: noWait,
        maxConsecutiveIncomplete: 3,
      });

      expect(statusesOf(result.scenarios)).toEqual(["incomplete", "incomplete", "recorded"]);
    }, TIMEOUT_MS);

  it("keeps the complete recording of a run that stops early", async () => {
      const result = await recordSuite({
        scenarios,
        recordingsDir,
        createAdapters: scripted({
          "claimed-check-first-order": GOOD_RESPONSES["claimed-check-first-order"] ?? [],
          "near-miss-shipping-time": RATE_LIMIT,
          "order-status-basic": RATE_LIMIT,
        }).createAdapters,
        recordedAt: () => RECORDED_AT,
        sleep: noWait,
      });

      expect(statusesOf(result.scenarios)).toEqual(["recorded", "incomplete", "incomplete"]);
      const recording = await readRecording(fileOf("claimed-check-first-order"));
      expect(recording?.scenarioId).toBe("claimed-check-first-order");
      expect(recording?.recordedAt).toBe(RECORDED_AT);
      expect(await filesBelow(recordingsDir)).toEqual(["conversation/claimed-check-first-order.json"]);
    }, TIMEOUT_MS);

  it("calls onScenario one time for each scenario in sequence, after the file write of a recorded scenario", async () => {
      const seen: { readonly result: RecordedScenario; readonly fileThere: boolean }[] = [];

      const result = await recordSuite({
        scenarios,
        recordingsDir,
        createAdapters: scripted({
          "claimed-check-first-order": GOOD_RESPONSES["claimed-check-first-order"] ?? [],
          "near-miss-shipping-time": RATE_LIMIT,
          "order-status-basic": RATE_LIMIT,
        }).createAdapters,
        recordedAt: () => RECORDED_AT,
        sleep: noWait,
        onScenario: (item) => {
          seen.push({ result: item, fileThere: existsSync(fileOf(item.id)) });
        },
      });

      expect(seen.map((item) => item.result)).toEqual(result.scenarios);
      expect(seen.map((item) => [item.result.id, item.result.status, item.fileThere])).toEqual([
        ["claimed-check-first-order", "recorded", true],
        ["near-miss-shipping-time", "incomplete", false],
        ["order-status-basic", "incomplete", false],
      ]);
    }, TIMEOUT_MS);

  it("calls onScenario also for a scenario that did not start", async () => {
      const seen: RecordedScenario[] = [];

      await recordSuite({
        scenarios,
        recordingsDir,
        createAdapters: scripted({
          "claimed-check-first-order": RATE_LIMIT,
          "near-miss-shipping-time": RATE_LIMIT,
          "order-status-basic": GOOD_RESPONSES["order-status-basic"] ?? [],
        }).createAdapters,
        recordedAt: () => RECORDED_AT,
        sleep: noWait,
        onScenario: (item) => {
          seen.push(item);
        },
      });

      expect(seen.map((item) => [item.id, item.status])).toEqual([
        ["claimed-check-first-order", "incomplete"],
        ["near-miss-shipping-time", "incomplete"],
        ["order-status-basic", "not_started"],
      ]);
    }, TIMEOUT_MS);

  it("gives the tool choice of each request to the adapter", async () => {
      const factory = scripted(GOOD_RESPONSES);

      await recordSuite({
        scenarios: scenarios.filter((entry) => entry.scenario.id === "order-status-basic"),
        recordingsDir,
        createAdapters: factory.createAdapters,
        recordedAt: () => RECORDED_AT,
        sleep: noWait,
      });

      const first = factory.adapters.get("order-status-basic")?.[0];
      expect(first?.recordedCalls.map((call) => call.toolChoice)).toEqual(["required", "auto"]);
    }, TIMEOUT_MS);
});

/** The text of the HTTP 429 message of day 1 of the E7 live record run, without the organization. */
const DAY_1_MESSAGE =
  "Rate limit reached for model `qwen/qwen3.8-27b` service tier `on_demand` on requests per minute (RPM): " +
  "Limit 10, Used 10, Requested 1. Please try again in 6s.";

/** An HTTP 429 error as the Groq adapter gives it. */
const HTTP_429: ScriptedLlmResponse = {
  kind: "error",
  error: new AdapterError({ stage: "llm", code: "llm_rate_limit", message: DAY_1_MESSAGE, retryable: true, statusCode: 429 }),
};

const HTTP_500: ScriptedLlmResponse = {
  kind: "error",
  error: new AdapterError({ stage: "llm", code: "llm_error", message: "HTTP 500", retryable: true, statusCode: 500 }),
};

/**
 * A fake clock for a record run. With `realMs` 0, each sleep moves the clock by its value at once,
 * with no real wait. With `realMs` above 0, the clock also moves by the real time, and a sleep of
 * `ms` waits `realMs` of real time. In that real time, the clock moves `ms` more at a constant rate,
 * as in a real wait. Thus the session runs while the clock moves.
 */
interface RecordClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly sleeps: number[];
}

function recordClock(realMs = 0): RecordClock {
  let offset = 0;
  let current: { readonly start: number; readonly ms: number } | null = null;
  const sleeps: number[] = [];
  return {
    now: () => {
      if (realMs === 0) {
        return offset;
      }
      const real = performance.now();
      const partial = current === null ? 0 : Math.min(current.ms, ((real - current.start) / realMs) * current.ms);
      return real + offset + partial;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      if (realMs > 0) {
        current = { start: performance.now(), ms };
        await new Promise((resolve) => setTimeout(resolve, realMs));
        current = null;
      }
      offset += ms;
    },
    sleeps,
  };
}

/** The number of requests of each adapter of a scenario, in the sequence of the models of the session config. */
function callCountsOf(adapters: readonly FakeLlmAdapter[]): number[] {
  return adapters.map((adapter) => adapter.recordedCalls.length);
}

/** `first` requests for the first model, and 0 for each failover model. */
function expectedCalls(first: number): number[] {
  return DEFAULT_SESSION_CONFIG.llmModels.map((_entry, index) => (index === 0 ? first : 0));
}

/** Gives the factory of `base` with the time of the clock at each request to the first adapter of a scenario. */
function timed(base: Scripted, clock: RecordClock): { readonly createAdapters: Scripted["createAdapters"]; readonly times: number[] } {
  const times: number[] = [];
  return {
    times,
    createAdapters: (scenarioId) =>
      base.createAdapters(scenarioId).map((adapter, index) =>
        index > 0
          ? adapter
          : {
              name: adapter.name,
              model: adapter.model,
              stream: (...args: Parameters<FakeLlmAdapter["stream"]>) => {
                times.push(clock.now());
                return (adapter as FakeLlmAdapter).stream(...args);
              },
            },
      ),
  };
}

function scenariosOf(...ids: string[]): readonly LoadedScenario[] {
  return scenarios.filter((entry) => ids.includes(entry.scenario.id));
}

describe("recordSuite request pacing and rate-limit retries", () => {
  it("has the record constants of the request pacing", () => {
    expect(RECORD_MIN_REQUEST_INTERVAL_MS).toBe(6500);
    expect(RECORD_RATE_LIMIT_MAX_RETRIES).toBe(2);
  });

  it("waits 6500 ms of the fake clock between the 2 requests of one tool turn", async () => {
    const clock = recordClock();
    const factory = timed(scripted(GOOD_RESPONSES), clock);

    const result = await recordSuite({
      scenarios: scenariosOf("order-status-basic"),
      recordingsDir,
      createAdapters: factory.createAdapters,
      recordedAt: () => RECORDED_AT,
      now: clock.now,
      sleep: clock.sleep,
      minRequestIntervalMs: RECORD_MIN_REQUEST_INTERVAL_MS,
    });

    expect(statusesOf(result.scenarios)).toEqual(["recorded"]);
    expect(result.requests).toBe(2);
    expect(factory.times).toHaveLength(2);
    expect((factory.times[1] ?? 0) - (factory.times[0] ?? 0)).toBeGreaterThanOrEqual(RECORD_MIN_REQUEST_INTERVAL_MS);
    expect(clock.sleeps).toEqual([6500]);
  }, TIMEOUT_MS);

  it("keeps 6500 ms between each 2 requests of the 3 seed scenarios, and keeps the wait of 8000 ms before a turn", async () => {
    const clock = recordClock();
    const factory = timed(scripted(GOOD_RESPONSES), clock);

    const result = await recordSuite({
      scenarios,
      recordingsDir,
      createAdapters: factory.createAdapters,
      recordedAt: () => RECORDED_AT,
      now: clock.now,
      sleep: clock.sleep,
      minRequestIntervalMs: RECORD_MIN_REQUEST_INTERVAL_MS,
    });

    expect(statusesOf(result.scenarios)).toEqual(["recorded", "recorded", "recorded"]);
    expect(result.requests).toBe(9);
    expect(factory.times).toHaveLength(9);
    const intervals = factory.times.slice(1).map((time, index) => time - (factory.times[index] ?? 0));
    expect(intervals.every((interval) => interval >= RECORD_MIN_REQUEST_INTERVAL_MS)).toBe(true);
    // claimed-check-first-order: tool turn, turn, tool turn, turn. Then near-miss-shipping-time and order-status-basic.
    expect(clock.sleeps).toEqual([6500, 8000, 8000, 6500, 8000, 8000, 8000, 6500]);
    const suite = await runSuite({ scenariosDir, recordingsDir });
    expect(suite.scenarios.map((item) => [item.id, item.status])).toEqual(SEED_IDS.map((id) => [id, "pass"]));
  }, TIMEOUT_MS);

  it("records a scenario after an HTTP 429 and a success, and counts 2 requests", async () => {
    const clock = recordClock();
    const factory = scripted({
      "near-miss-shipping-time": [HTTP_429, ...(GOOD_RESPONSES["near-miss-shipping-time"] ?? [])],
    });
    const retries: unknown[] = [];

    const result = await recordSuite({
      scenarios: scenariosOf("near-miss-shipping-time"),
      recordingsDir,
      createAdapters: factory.createAdapters,
      recordedAt: () => RECORDED_AT,
      now: clock.now,
      sleep: clock.sleep,
      minRequestIntervalMs: RECORD_MIN_REQUEST_INTERVAL_MS,
      onRateLimitRetry: (retry) => {
        retries.push(retry);
      },
    });

    expect(statusesOf(result.scenarios)).toEqual(["recorded"]);
    expect(result.scenarios[0]?.requests).toBe(2);
    expect(result.requests).toBe(2);
    expect(result.scenarios[0]?.problems).toEqual([]);
    expect(clock.sleeps).toEqual([7000]);
    expect(retries).toEqual([{ scenarioId: "near-miss-shipping-time", waitMs: 7000, retry: 1 }]);
    const adapters = factory.adapters.get("near-miss-shipping-time") ?? [];
    expect(callCountsOf(adapters)).toEqual(expectedCalls(2));
    const recording = await readRecording(fileOf("near-miss-shipping-time"));
    expect(recording?.entries).toHaveLength(1);
    const suite = await runSuite({ scenariosDir, recordingsDir });
    expect(suite.scenarios.find((item) => item.id === "near-miss-shipping-time")?.status).toBe("pass");
  }, TIMEOUT_MS);

  it("gives an incomplete scenario after 3 HTTP 429 errors for one request, and counts 3 requests", async () => {
    const clock = recordClock();
    const factory = scripted({ "near-miss-shipping-time": [HTTP_429, HTTP_429, HTTP_429] });

    const result = await recordSuite({
      scenarios: scenariosOf("near-miss-shipping-time"),
      recordingsDir,
      createAdapters: factory.createAdapters,
      recordedAt: () => RECORDED_AT,
      now: clock.now,
      sleep: clock.sleep,
      minRequestIntervalMs: RECORD_MIN_REQUEST_INTERVAL_MS,
    });

    expect(statusesOf(result.scenarios)).toEqual(["incomplete"]);
    expect(result.scenarios[0]?.requests).toBe(3);
    expect(result.scenarios[0]?.recordingFile).toBeNull();
    expect(result.scenarios[0]?.problems).toEqual([
      `Request 1 (${DEFAULT_SESSION_CONFIG.llmModels[0]?.model ?? ""}): the LLM gave an error (${DAY_1_MESSAGE}).`,
    ]);
    expect(clock.sleeps).toEqual([7000, 7000]);
    const adapters = factory.adapters.get("near-miss-shipping-time") ?? [];
    expect(callCountsOf(adapters)).toEqual(expectedCalls(3));
    expect(await filesBelow(recordingsDir)).toEqual([]);
  }, TIMEOUT_MS);

  it("does not send a request again after an error that is not HTTP 429", async () => {
    const clock = recordClock();
    const factory = scripted({ "near-miss-shipping-time": [HTTP_500] });

    const result = await recordSuite({
      scenarios: scenariosOf("near-miss-shipping-time"),
      recordingsDir,
      createAdapters: factory.createAdapters,
      recordedAt: () => RECORDED_AT,
      now: clock.now,
      sleep: clock.sleep,
      minRequestIntervalMs: RECORD_MIN_REQUEST_INTERVAL_MS,
    });

    expect(statusesOf(result.scenarios)).toEqual(["incomplete"]);
    expect(result.scenarios[0]?.requests).toBe(1);
    expect(clock.sleeps).toEqual([]);
    const adapters = factory.adapters.get("near-miss-shipping-time") ?? [];
    expect(callCountsOf(adapters)).toEqual(expectedCalls(1));
  }, TIMEOUT_MS);

  it("sends no request again after an HTTP 429 when maxRateLimitRetries is 0", async () => {
    const clock = recordClock();

    const result = await recordSuite({
      scenarios: scenariosOf("near-miss-shipping-time"),
      recordingsDir,
      createAdapters: scripted({ "near-miss-shipping-time": [HTTP_429, ...(GOOD_RESPONSES["near-miss-shipping-time"] ?? [])] })
        .createAdapters,
      recordedAt: () => RECORDED_AT,
      now: clock.now,
      sleep: clock.sleep,
      maxRateLimitRetries: 0,
    });

    expect(statusesOf(result.scenarios)).toEqual(["incomplete"]);
    expect(result.requests).toBe(1);
    expect(clock.sleeps).toEqual([]);
  }, TIMEOUT_MS);

  it("keeps the virtual time of the session still while the run waits, with real pacing", async () => {
    // Each wait takes 40 ms of real time, and in that time the clock moves by the value of the wait.
    // The session runs in the wait. If the wait moved the virtual time, the first-token timeout of
    // 2000 ms would send a request to a failover model.
    const clock = recordClock(40);
    const factory = scripted({
      "order-status-basic": [HTTP_429, ...(GOOD_RESPONSES["order-status-basic"] ?? [])],
    });

    const result = await recordSuite({
      scenarios: scenariosOf("order-status-basic"),
      recordingsDir,
      createAdapters: factory.createAdapters,
      recordedAt: () => RECORDED_AT,
      pacing: "real",
      now: clock.now,
      sleep: clock.sleep,
      minRequestIntervalMs: RECORD_MIN_REQUEST_INTERVAL_MS,
    });

    expect(statusesOf(result.scenarios)).toEqual(["recorded"]);
    expect(result.requests).toBe(3);
    expect(clock.sleeps[0]).toBe(7000);
    expect(clock.sleeps).toHaveLength(2);
    const adapters = factory.adapters.get("order-status-basic") ?? [];
    expect(callCountsOf(adapters)).toEqual(expectedCalls(3));
    const suite = await runSuite({ scenariosDir, recordingsDir });
    expect(suite.scenarios.find((item) => item.id === "order-status-basic")?.status).toBe("pass");
  }, TIMEOUT_MS);
});
