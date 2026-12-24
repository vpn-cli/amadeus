import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FakeLlmAdapter } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError } from "@amadeus/server/src/adapters/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readRecording } from "../replay/recording-store.js";
import { RECORD_TURN_DELAY_MS } from "../record/record-suite.js";
import { callerSuite } from "./caller-suite.js";
import { DEFAULT_CALLER_MODEL } from "./config.js";
import { type LoadedPersona, loadPersonas } from "./persona-loader.js";
import { type RecordCallerCallsOptions, recordCallerCalls } from "./record-calls.js";
import { CALLER_TEST_RECORDED_AT, GOOD_CALL_SCRIPTS, scriptedAgents, scriptedCaller } from "./testing.js";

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
