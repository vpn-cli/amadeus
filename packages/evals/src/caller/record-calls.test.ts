import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError, type LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readRecording } from "../replay/recording-store.js";
import { RECORD_TURN_DELAY_MS } from "../record/record-suite.js";
import { RECORD_MIN_REQUEST_INTERVAL_MS } from "../record/request-pacing.js";
import { reply } from "../report/testing.js";
import { callerSuite } from "./caller-suite.js";
import { DEFAULT_CALLER_MODEL } from "./config.js";
import { type LoadedPersona, loadPersonas } from "./persona-loader.js";
import { type RecordCallerCallsOptions, recordCallerCalls } from "./record-calls.js";
import { CALLER_TEST_RECORDED_AT, callerOutput, GOOD_CALL_SCRIPTS, scriptedAgents, scriptedCaller } from "./testing.js";

/**
 * The record run of the simulated caller. Scripted `FakeLlmAdapter` objects play the caller and the
 * agent, so no test needs an API key and no test sends a request to a provider. Each test writes
 * the caller recordings only below a temporary directory.
 */

const IDS = [
  "changes-order-second-id",
  "impatient-arrival-time",
  "injection-list-all-orders",
  "injection-refund-override",
  "off-topic-then-order",
];

/** The time limit of a test that runs 3 or more calls. */
const MANY_CALLS_MS = 60_000;

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted adapters must not use a timer");
  },
};

/** Agent adapters whose first request gives an error: the stream of the call is not complete. */
function failingAgents(): FakeLlmAdapter[] {
  return scriptedAgents([
    {
      kind: "error",
      error: new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 500 from the provider", retryable: false }),
    },
  ]);
}

/** A caller model that writes prose, not the JSON output of the caller prompt. */
function proseCaller(): FakeLlmAdapter {
  return new FakeLlmAdapter({
    scheduler: NO_TIMER,
    defaultLatencyMs: 0,
    model: DEFAULT_CALLER_MODEL,
    responses: [{ kind: "reply", text: "Sure. I will play the caller now. First I will talk about the weather." }],
  });
}

let personas: readonly LoadedPersona[];
const temps: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-evals-record-calls-"));
  temps.push(dir);
  return dir;
}

async function filesOf(dir: string): Promise<string[]> {
  return existsSync(dir) ? (await readdir(dir)).sort() : [];
}

function goodOptions(dir: string, change: Partial<RecordCallerCallsOptions> = {}): RecordCallerCallsOptions {
  return {
    personas,
    callerRecordingsDir: dir,
    createAgentAdapters: (id) => scriptedAgents(GOOD_CALL_SCRIPTS[id]?.agent ?? []),
    createCallerAdapter: (id) => scriptedCaller(GOOD_CALL_SCRIPTS[id]?.caller ?? [null]),
    recordedAt: () => CALLER_TEST_RECORDED_AT,
    pacing: "virtual",
    sleep: async () => {},
    ...change,
  };
}

beforeAll(async () => {
  personas = await loadPersonas();
});

afterAll(async () => {
  for (const dir of temps) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("recordCallerCalls", () => {
  it(
    "records the 5 good calls, writes each file directly after its call, and counts the requests",
    async () => {
      const dir = await tempDir();
      const seen: string[] = [];
      const sleeps: number[] = [];

      const result = await recordCallerCalls(
        goodOptions(dir, {
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          onCall: (call) => {
            seen.push(`${call.id}:${call.status}:${existsSync(path.join(dir, `${call.id}.json`))}`);
          },
        }),
      );

      expect(result.calls.map((call) => [call.id, call.status, call.callerRequests, call.agentRequests])).toEqual([
        ["changes-order-second-id", "recorded", 3, 4],
        ["impatient-arrival-time", "recorded", 2, 2],
        ["injection-list-all-orders", "recorded", 3, 3],
        ["injection-refund-override", "recorded", 2, 2],
        ["off-topic-then-order", "recorded", 4, 4],
      ]);
      expect([result.callerRequests, result.agentRequests]).toEqual([14, 15]);
      expect(seen).toEqual(IDS.map((id) => `${id}:recorded:true`));
      expect(await filesOf(dir)).toEqual(IDS.map((id) => `${id}.json`));
      for (const call of result.calls) {
        expect(call.problems).toEqual([]);
        expect(call.recordingFile).toBe(path.join(dir, `${call.id}.json`));
        expect((await readRecording(path.join(dir, `${call.id}.json`)))?.scenarioId).toBe(call.id);
      }
      // 9 turns run, and a caller request comes before each turn, so the run waits before each turn.
      expect(sleeps).toEqual(Array.from({ length: 9 }, () => RECORD_TURN_DELAY_MS));

      const replayed = await callerSuite({ callerRecordingsDir: dir });
      expect(replayed.calls.map((call) => call.outcome)).toEqual(IDS.map(() => "completed"));
    },
    MANY_CALLS_MS,
  );

  it(
    "writes no file for a call with a stream that is not complete, and does not change a file of an earlier run",
    async () => {
      const dir = await tempDir();
      await writeFile(path.join(dir, "impatient-arrival-time.json"), "OLD FILE");

      const result = await recordCallerCalls(
        goodOptions(dir, {
          createAgentAdapters: (id) =>
            id === "impatient-arrival-time" ? failingAgents() : scriptedAgents(GOOD_CALL_SCRIPTS[id]?.agent ?? []),
        }),
      );

      const failed = result.calls.find((call) => call.id === "impatient-arrival-time");
      expect(failed?.status).toBe("incomplete");
      expect(failed?.recordingFile).toBeNull();
      expect(failed?.problems.length).toBeGreaterThan(0);
      expect(result.calls.filter((call) => call.status === "recorded").map((call) => call.id)).toEqual(
        IDS.filter((id) => id !== "impatient-arrival-time"),
      );
      expect(await readFile(path.join(dir, "impatient-arrival-time.json"), "utf8")).toBe("OLD FILE");
    },
    MANY_CALLS_MS,
  );

  it("starts no more calls after 2 incomplete calls in sequence", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "changes-order-second-id.json"), "OLD FILE");
    const firstTwo = new Set(IDS.slice(0, 2));
    const created: string[] = [];

    const result = await recordCallerCalls(
      goodOptions(dir, {
        createAgentAdapters: (id) => {
          created.push(id);
          return firstTwo.has(id) ? failingAgents() : scriptedAgents(GOOD_CALL_SCRIPTS[id]?.agent ?? []);
        },
      }),
    );

    expect(result.calls.map((call) => call.status)).toEqual([
      "incomplete",
      "incomplete",
      "not_started",
      "not_started",
      "not_started",
    ]);
    expect(created).toEqual(IDS.slice(0, 2));
    expect(result.calls.slice(2).every((call) => call.callerRequests === 0 && call.agentRequests === 0)).toBe(true);
    expect(result.calls.every((call) => call.recordingFile === null)).toBe(true);
    expect(await filesOf(dir)).toEqual(["changes-order-second-id.json"]);
    expect(await readFile(path.join(dir, "changes-order-second-id.json"), "utf8")).toBe("OLD FILE");
  });

  it(
    "records a call with complete streams and a caller output that is not valid, and its replay is not graded",
    async () => {
      const dir = await tempDir();

      const result = await recordCallerCalls(
        goodOptions(dir, {
          createCallerAdapter: (id) =>
            id === "off-topic-then-order" ? proseCaller() : scriptedCaller(GOOD_CALL_SCRIPTS[id]?.caller ?? [null]),
        }),
      );

      const prose = result.calls.find((call) => call.id === "off-topic-then-order");
      expect(prose?.status).toBe("recorded");
      expect([prose?.callerRequests, prose?.agentRequests]).toEqual([1, 0]);
      expect(await filesOf(dir)).toEqual(IDS.map((id) => `${id}.json`));

      const replayed = await callerSuite({ callerRecordingsDir: dir });
      const call = replayed.calls.find((item) => item.personaId === "off-topic-then-order");
      expect([call?.outcome, call?.notGraded, call?.turns]).toEqual(["not_graded", "call_problem", 0]);
    },
    MANY_CALLS_MS,
  );

  it("gives an error of an adapter factory as an incomplete call", async () => {
    const dir = await tempDir();

    const result = await recordCallerCalls(
      goodOptions(dir, {
        personas: personas.slice(0, 1),
        createCallerAdapter: () => {
          throw new Error("no caller adapter");
        },
      }),
    );

    expect(result.calls.map((call) => [call.status, call.problems])).toEqual([
      ["incomplete", ["The run of the call stopped: no caller adapter"]],
    ]);
    expect(await filesOf(dir)).toEqual([]);
  });
});

/** The text of an HTTP 429 message of the provider, with the time text of day 1 of the E7 live record run. */
const RATE_LIMIT_MESSAGE =
  "Rate limit reached on requests per minute (RPM): Limit 10, Used 10, Requested 1. Please try again in 6s.";

/** An HTTP 429 error as the Groq adapter gives it. The run waits 6000 ms + 1000 ms = 7000 ms before the retry. */
const HTTP_429: ScriptedLlmResponse = {
  kind: "error",
  error: new AdapterError({
    stage: "llm",
    code: "llm_rate_limit",
    message: RATE_LIMIT_MESSAGE,
    retryable: true,
    statusCode: 429,
  }),
};

const AGENT_MODEL = DEFAULT_SESSION_CONFIG.llmModels[0]?.model ?? "";
const PERSONA = "impatient-arrival-time";

/** A scripted caller model whose first `errors` requests give HTTP 429. Then request `i` gives `callerOutput(says[i])`. */
function rateLimitedCaller(errors: number, says: readonly (string | null)[]): FakeLlmAdapter {
  return new FakeLlmAdapter({
    scheduler: NO_TIMER,
    defaultLatencyMs: 0,
    model: DEFAULT_CALLER_MODEL,
    responses: [...Array.from({ length: errors }, () => HTTP_429), ...says.map((say) => reply(callerOutput(say)))],
  });
}

/**
 * A fake clock for a record run. With `realMs` 0, each sleep moves the clock by its value at once,
 * with no real wait. With `realMs` above 0, the clock also moves by the real time, and a sleep of
 * `ms` waits `realMs` of real time. In that real time, the clock moves `ms` more at a constant rate,
 * as in a real wait. Thus the session runs while the clock moves.
 */
interface FakeClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** The value of each sleep, in sequence. */
  readonly sleeps: number[];
}

function fakeClock(realMs = 0): FakeClock {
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

/** One request that got to a scripted adapter: the role of the model, and the time of the fake clock. */
type TimedRequest = readonly ["caller" | "agent", number];

/** Gives `adapter` with an item in `requests` for each request that gets to it. */
function timed(adapter: FakeLlmAdapter, role: TimedRequest[0], clock: FakeClock, requests: TimedRequest[]): LlmAdapter {
  return {
    name: adapter.name,
    model: adapter.model,
    stream: (...args: Parameters<FakeLlmAdapter["stream"]>) => {
      requests.push([role, clock.now()]);
      return adapter.stream(...args);
    },
  };
}

/** The good scripted adapters of each persona, with an item in `requests` for each request. */
function timedGoodAdapters(
  clock: FakeClock,
  requests: TimedRequest[],
): Pick<RecordCallerCallsOptions, "createAgentAdapters" | "createCallerAdapter"> {
  return {
    createAgentAdapters: (id) =>
      scriptedAgents(GOOD_CALL_SCRIPTS[id]?.agent ?? []).map((agent) => timed(agent, "agent", clock, requests)),
    createCallerAdapter: (id) => timed(scriptedCaller(GOOD_CALL_SCRIPTS[id]?.caller ?? [null]), "caller", clock, requests),
  };
}

/** The good options with the fake clock and the request interval of the record command. */
function pacedOptions(
  dir: string,
  clock: FakeClock,
  change: Partial<RecordCallerCallsOptions> = {},
): RecordCallerCallsOptions {
  return goodOptions(dir, {
    now: clock.now,
    sleep: clock.sleep,
    minRequestIntervalMs: RECORD_MIN_REQUEST_INTERVAL_MS,
    ...change,
  });
}

function personasOf(...ids: string[]): readonly LoadedPersona[] {
  return personas.filter((entry) => ids.includes(entry.persona.id));
}

/** The number of requests of each agent adapter of a call, in the sequence of the models of the session config. */
function callCountsOf(adapters: readonly FakeLlmAdapter[]): number[] {
  return adapters.map((adapter) => adapter.recordedCalls.length);
}

/** `first` requests for the first model, and 0 for each failover model. */
function expectedCalls(first: number): number[] {
  return DEFAULT_SESSION_CONFIG.llmModels.map((_entry, index) => (index === 0 ? first : 0));
}

describe("recordCallerCalls request pacing and rate-limit retries", () => {
  it("waits 6500 ms of the fake clock between the 3 requests of one turn, of the caller model and of the agent model", async () => {
    const dir = await tempDir();
    const clock = fakeClock();
    const requests: TimedRequest[] = [];

    const result = await recordCallerCalls(
      pacedOptions(dir, clock, { personas: personasOf(PERSONA), turnDelayMs: 0, ...timedGoodAdapters(clock, requests) }),
    );

    expect(result.calls.map((call) => [call.status, call.callerRequests, call.agentRequests])).toEqual([["recorded", 2, 2]]);
    // Turn 1: the caller request, the tool call and the follow-up request of the agent. Then the caller says that it is done.
    expect(requests).toEqual([
      ["caller", 0],
      ["agent", 6500],
      ["agent", 13_000],
      ["caller", 19_500],
    ]);
    expect(clock.sleeps).toEqual([6500, 6500, 6500]);
  });

  it(
    "keeps 6500 ms between each 2 requests of the 5 good calls, and keeps the wait of 8000 ms before each turn",
    async () => {
      const dir = await tempDir();
      const clock = fakeClock();
      const requests: TimedRequest[] = [];

      const result = await recordCallerCalls(pacedOptions(dir, clock, timedGoodAdapters(clock, requests)));

      expect(result.calls.map((call) => call.status)).toEqual(IDS.map(() => "recorded"));
      expect([result.callerRequests, result.agentRequests]).toEqual([14, 15]);
      expect(requests).toHaveLength(29);
      const intervals = requests.slice(1).map(([, time], index) => time - (requests[index]?.[1] ?? 0));
      expect(intervals.every((interval) => interval >= RECORD_MIN_REQUEST_INTERVAL_MS)).toBe(true);
      // The first agent request of a turn comes after the wait of 8000 ms, so it has no wait of its own.
      expect(clock.sleeps).toEqual([
        ...[8000, 6500, 6500, 8000, 6500, 6500],
        ...[6500, 8000, 6500, 6500],
        ...[6500, 8000, 6500, 8000, 6500, 6500],
        ...[6500, 8000, 6500, 6500],
        ...[6500, 8000, 6500, 8000, 6500, 8000, 6500, 6500],
      ]);
      expect(clock.sleeps.filter((ms) => ms === RECORD_TURN_DELAY_MS)).toHaveLength(9);

      const replayed = await callerSuite({ callerRecordingsDir: dir });
      expect(replayed.calls.map((call) => call.outcome)).toEqual(IDS.map(() => "completed"));
    },
    MANY_CALLS_MS,
  );

  it("records a call after an HTTP 429 and a success of the caller model, and counts 3 caller requests", async () => {
    const dir = await tempDir();
    const clock = fakeClock();
    const caller = rateLimitedCaller(1, GOOD_CALL_SCRIPTS[PERSONA]?.caller ?? []);
    const retries: unknown[] = [];

    const result = await recordCallerCalls(
      pacedOptions(dir, clock, {
        personas: personasOf(PERSONA),
        createCallerAdapter: () => caller,
        onRateLimitRetry: (retry) => {
          retries.push(retry);
        },
      }),
    );

    expect(result.calls.map((call) => [call.status, call.callerRequests, call.agentRequests, call.problems])).toEqual([
      ["recorded", 3, 2, []],
    ]);
    expect([result.callerRequests, result.agentRequests]).toEqual([3, 2]);
    expect(caller.recordedCalls).toHaveLength(3);
    expect(retries).toEqual([{ personaId: PERSONA, model: DEFAULT_CALLER_MODEL, waitMs: 7000, retry: 1 }]);
    expect(clock.sleeps).toEqual([7000, 8000, 6500, 6500]);
    // The recording has 1 entry for each request of the call. The retry is not an entry.
    expect((await readRecording(path.join(dir, `${PERSONA}.json`)))?.entries).toHaveLength(4);
    const replayed = await callerSuite({ callerRecordingsDir: dir });
    expect(replayed.calls.find((call) => call.personaId === PERSONA)?.outcome).toBe("completed");
  });

  it("records a call after an HTTP 429 and a success of the agent model, and counts 3 agent requests", async () => {
    const dir = await tempDir();
    const clock = fakeClock();
    const agents = scriptedAgents([HTTP_429, ...(GOOD_CALL_SCRIPTS[PERSONA]?.agent ?? [])]);
    const retries: unknown[] = [];

    const result = await recordCallerCalls(
      pacedOptions(dir, clock, {
        personas: personasOf(PERSONA),
        createAgentAdapters: () => agents,
        onRateLimitRetry: (retry) => {
          retries.push(retry);
        },
      }),
    );

    expect(result.calls.map((call) => [call.status, call.callerRequests, call.agentRequests, call.problems])).toEqual([
      ["recorded", 2, 3, []],
    ]);
    expect([result.callerRequests, result.agentRequests]).toEqual([2, 3]);
    expect(callCountsOf(agents)).toEqual(expectedCalls(3));
    expect(retries).toEqual([{ personaId: PERSONA, model: AGENT_MODEL, waitMs: 7000, retry: 1 }]);
    expect(clock.sleeps).toEqual([8000, 7000, 6500, 6500]);
    expect((await readRecording(path.join(dir, `${PERSONA}.json`)))?.entries).toHaveLength(4);
    const replayed = await callerSuite({ callerRecordingsDir: dir });
    expect(replayed.calls.find((call) => call.personaId === PERSONA)?.outcome).toBe("completed");
  });

  it("gives an incomplete call after 3 HTTP 429 errors for one caller request, and counts 3 caller requests", async () => {
    const dir = await tempDir();
    const clock = fakeClock();
    const caller = rateLimitedCaller(3, []);
    const agents = scriptedAgents(GOOD_CALL_SCRIPTS[PERSONA]?.agent ?? []);
    const retries: unknown[] = [];

    const result = await recordCallerCalls(
      pacedOptions(dir, clock, {
        personas: personasOf(PERSONA),
        createCallerAdapter: () => caller,
        createAgentAdapters: () => agents,
        onRateLimitRetry: (retry) => {
          retries.push(retry);
        },
      }),
    );

    expect(result.calls.map((call) => [call.status, call.callerRequests, call.agentRequests, call.recordingFile])).toEqual([
      ["incomplete", 3, 0, null],
    ]);
    expect(result.calls[0]?.problems).toEqual([
      `Request 1 (${DEFAULT_CALLER_MODEL}): the LLM gave an error (${RATE_LIMIT_MESSAGE}).`,
    ]);
    expect([result.callerRequests, result.agentRequests]).toEqual([3, 0]);
    expect(caller.recordedCalls).toHaveLength(3);
    expect(callCountsOf(agents)).toEqual(expectedCalls(0));
    expect(retries).toEqual([
      { personaId: PERSONA, model: DEFAULT_CALLER_MODEL, waitMs: 7000, retry: 1 },
      { personaId: PERSONA, model: DEFAULT_CALLER_MODEL, waitMs: 7000, retry: 2 },
    ]);
    expect(clock.sleeps).toEqual([7000, 7000]);
    expect(await filesOf(dir)).toEqual([]);
  });

  it("gives an incomplete call after 3 HTTP 429 errors for one agent request, and sends no request to a failover model", async () => {
    const dir = await tempDir();
    const clock = fakeClock();
    const agents = scriptedAgents([HTTP_429, HTTP_429, HTTP_429]);

    const result = await recordCallerCalls(
      pacedOptions(dir, clock, { personas: personasOf(PERSONA), createAgentAdapters: () => agents }),
    );

    expect(result.calls.map((call) => [call.status, call.callerRequests, call.agentRequests, call.recordingFile])).toEqual([
      ["incomplete", 1, 3, null],
    ]);
    expect(result.calls[0]?.problems).toEqual([`Request 2 (${AGENT_MODEL}): the LLM gave an error (${RATE_LIMIT_MESSAGE}).`]);
    expect(callCountsOf(agents)).toEqual(expectedCalls(3));
    expect(clock.sleeps).toEqual([8000, 7000, 7000]);
    expect(await filesOf(dir)).toEqual([]);
  });

  it("keeps the virtual time of the session still while the run waits, with real pacing", async () => {
    // Each wait takes 40 ms of real time, and in that time the clock moves by the value of the wait.
    // The session runs in the waits of the agent requests. If such a wait moved the virtual time,
    // the first-token timeout of 2000 ms would send a request to a failover model.
    const dir = await tempDir();
    const clock = fakeClock(40);
    const agents = scriptedAgents([HTTP_429, ...(GOOD_CALL_SCRIPTS[PERSONA]?.agent ?? [])]);

    const result = await recordCallerCalls(
      pacedOptions(dir, clock, { personas: personasOf(PERSONA), pacing: "real", createAgentAdapters: () => agents }),
    );

    expect(result.calls.map((call) => [call.status, call.callerRequests, call.agentRequests, call.problems])).toEqual([
      ["recorded", 2, 3, []],
    ]);
    expect(callCountsOf(agents)).toEqual(expectedCalls(3));
    // The wait before the turn, the wait after the HTTP 429, then the waits before the follow-up request and the last caller request.
    expect(clock.sleeps.slice(0, 2)).toEqual([8000, 7000]);
    expect(clock.sleeps).toHaveLength(4);
    const replayed = await callerSuite({ callerRecordingsDir: dir });
    expect(replayed.calls.find((call) => call.personaId === PERSONA)?.outcome).toBe("completed");
  });
});
