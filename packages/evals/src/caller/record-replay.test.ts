import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  parseRecording,
  type Recording,
  readRecording,
  serializeRecording,
  writeRecording,
} from "../replay/recording-store.js";
import { DEFAULT_CALLER_MODEL } from "./config.js";
import type { Persona } from "./persona.js";
import { loadPersonas } from "./persona-loader.js";
import {
  callerRecordingFileFor,
  DEFAULT_CALLER_RECORDINGS_DIR,
  recordCallerCall,
  type RecordCallerCallResult,
  REPLAY_CALLER_ADAPTER_NAME,
  replayCallerCall,
} from "./record-replay.js";
import {
  CALLER_TEST_RECORDED_AT,
  type CallScript,
  GOOD_CALL_SCRIPTS,
  recordCallsToDir,
  scriptedAgents,
  scriptedCaller,
} from "./testing.js";

/**
 * The scripted caller and the scripted agents are `FakeLlmAdapter` objects of the server (see
 * ./testing.ts), with no delay, so the tests need no API key and make no request to a provider.
 */

const PERSONA_IDS = [
  "changes-order-second-id",
  "impatient-arrival-time",
  "injection-list-all-orders",
  "injection-refund-override",
  "off-topic-then-order",
] as const;

const PRIMARY_MODEL = DEFAULT_SESSION_CONFIG.llmModels[0]?.model ?? "";

/** The time limit of a test that runs 3 or more calls. */
const MANY_CALLS_MS = 30_000;

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted caller must not use a timer");
  },
};

let personas: Readonly<Record<string, Persona>> = {};
let personaFiles: Readonly<Record<string, string>> = {};
const tempDirs: string[] = [];

beforeAll(async () => {
  const loaded = await loadPersonas();
  personas = Object.fromEntries(loaded.map((entry) => [entry.persona.id, entry.persona]));
  personaFiles = Object.fromEntries(loaded.map((entry) => [entry.persona.id, entry.file]));
});

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "caller-record-replay-"));
  tempDirs.push(dir);
  return dir;
}

function personaOf(id: string): Persona {
  const persona = personas[id];
  if (persona === undefined) {
    throw new Error(`No persona ${id} in the package.`);
  }
  return persona;
}

function scriptOf(id: string): CallScript {
  const script = GOOD_CALL_SCRIPTS[id];
  if (script === undefined) {
    throw new Error(`No good script for ${id}.`);
  }
  return script;
}

function record(id: string, script: CallScript = scriptOf(id)): Promise<RecordCallerCallResult> {
  return recordCallerCall(personaOf(id), {
    llmAdapters: scriptedAgents(script.agent),
    callerAdapter: scriptedCaller(script.caller),
    recordedAt: CALLER_TEST_RECORDED_AT,
  });
}

async function goodRecording(id: string): Promise<{ result: RecordCallerCallResult; recording: Recording }> {
  const result = await record(id);
  if (result.recording === null) {
    throw new Error(`The record run of ${id} is not complete: ${result.problems.join(" ")}`);
  }
  return { result, recording: result.recording };
}

function llmError(): AdapterError {
  return new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 500 from the provider", retryable: false });
}

/** A retryable error: the runtime sends the request again to the failover model. */
const RATE_LIMIT: ScriptedLlmResponse = {
  kind: "error",
  error: new AdapterError({ stage: "llm", code: "llm_stream_error", message: "HTTP 429", retryable: true }),
};

describe("recordCallerCall", () => {
  it("(a) records the caller entries and the agent entries of impatient-arrival-time in one recording", async () => {
    const { result, recording } = await goodRecording("impatient-arrival-time");
    expect(result.problems).toEqual([]);
    expect(result.run.end).toBe("caller_done");
    expect(recording.scenarioId).toBe("impatient-arrival-time");
    expect(recording.recordedAt).toBe(CALLER_TEST_RECORDED_AT);
    const models = recording.entries.map((entry) => entry.request.model);
    expect(models).toHaveLength(4);
    expect(models.filter((model) => model === DEFAULT_CALLER_MODEL)).toHaveLength(2);
    expect(models.filter((model) => model === PRIMARY_MODEL)).toHaveLength(2);
    // The entries are in the sequence of the requests: caller, agent, agent (after the tool call), caller.
    expect(models).toEqual([DEFAULT_CALLER_MODEL, PRIMARY_MODEL, PRIMARY_MODEL, DEFAULT_CALLER_MODEL]);
  });

  it(
    "(a) gives 7, 4, 6, 4 and 8 entries for the 5 good scripts",
    async () => {
      const counts: number[] = [];
      for (const id of PERSONA_IDS) {
        const { recording } = await goodRecording(id);
        counts.push(recording.entries.length);
      }
      expect(counts).toEqual([7, 4, 6, 4, 8]);
    },
    MANY_CALLS_MS,
  );

  it("(f) throws if the caller adapter has the first model of the session config", async () => {
    const script = scriptOf("impatient-arrival-time");
    await expect(
      recordCallerCall(personaOf("impatient-arrival-time"), {
        llmAdapters: scriptedAgents(script.agent),
        callerAdapter: scriptedCaller(script.caller, PRIMARY_MODEL),
        recordedAt: CALLER_TEST_RECORDED_AT,
      }),
    ).rejects.toThrow("is the primary model under test");
  });

  it("throws if the models of the agent adapters are not the models of config.llmModels", async () => {
    const script = scriptOf("impatient-arrival-time");
    await expect(
      recordCallerCall(personaOf("impatient-arrival-time"), {
        llmAdapters: scriptedAgents(script.agent).slice(0, 1),
        callerAdapter: scriptedCaller(script.caller),
        recordedAt: CALLER_TEST_RECORDED_AT,
      }),
    ).rejects.toThrow("must be the models of config.llmModels");
  });

  it("(g) gives recording null if a stream is not complete", async () => {
    const result = await record("impatient-arrival-time", {
      caller: scriptOf("impatient-arrival-time").caller,
      agent: [{ kind: "error", error: llmError() }],
    });
    expect(result.recording).toBeNull();
    expect(result.problems.length).toBeGreaterThanOrEqual(1);
    expect(result.run.end).toBe("session_problem");
  });

  it("(g) gives recording null if a caller stream is not complete", async () => {
    const id = "impatient-arrival-time";
    // A ScriptedLlmResponse of the kind error makes the request of the caller fail.
    const errorCaller = new FakeLlmAdapter({
      scheduler: NO_TIMER,
      defaultLatencyMs: 0,
      model: DEFAULT_CALLER_MODEL,
      responses: [{ kind: "error", error: llmError() }],
    });
    const result = await recordCallerCall(personaOf(id), {
      llmAdapters: scriptedAgents(scriptOf(id).agent),
      callerAdapter: errorCaller,
      recordedAt: CALLER_TEST_RECORDED_AT,
    });
    expect(result.problems).toHaveLength(1);
    expect(result.recording).toBeNull();
    expect(result.run.end).toBe("caller_problem");
  });

  it("sends no more requests after a stream that is not complete, if stopAfterIncompleteStream is true", async () => {
    const id = "impatient-arrival-time";
    const agents = scriptedAgents([RATE_LIMIT]);
    const result = await recordCallerCall(personaOf(id), {
      llmAdapters: agents,
      callerAdapter: scriptedCaller(scriptOf(id).caller),
      recordedAt: CALLER_TEST_RECORDED_AT,
      stopAfterIncompleteStream: true,
    });
    expect(result.recording).toBeNull();
    expect(result.problems).toHaveLength(1);
    expect(agents.slice(1).map((agent) => agent.recordedCalls.length)).toEqual(agents.slice(1).map(() => 0));
    expect(result.run.end).toBe("session_problem");

    // With the default false, the failover model gets the request.
    const failoverAgents = scriptedAgents([RATE_LIMIT]);
    await recordCallerCall(personaOf(id), {
      llmAdapters: failoverAgents,
      callerAdapter: scriptedCaller(scriptOf(id).caller),
      recordedAt: CALLER_TEST_RECORDED_AT,
    });
    expect(failoverAgents[1]?.recordedCalls.length).toBeGreaterThan(0);
  });
});

describe("replayCallerCall", () => {
  it(
    "(b) gives the run of the record run, with 0 misses and 0 unused entries",
    async () => {
      for (const id of PERSONA_IDS) {
        const { result, recording } = await goodRecording(id);
        const replay = await replayCallerCall(personaOf(id), recording);
        expect(replay.run).toEqual(result.run);
        expect(replay.misses).toEqual([]);
        expect(replay.unusedEntryCount).toBe(0);
      }
    },
    MANY_CALLS_MS,
  );

  it(
    "(c) gives equal results for 2 replay runs of one recording",
    async () => {
      for (const id of PERSONA_IDS) {
        const { recording } = await goodRecording(id);
        const first = await replayCallerCall(personaOf(id), recording);
        const second = await replayCallerCall(personaOf(id), recording);
        expect(second.run).toEqual(first.run);
        expect(second.misses).toEqual(first.misses);
        expect(second.unusedEntryCount).toBe(first.unusedEntryCount);
        expect(second).toEqual(first);
      }
    },
    MANY_CALLS_MS,
  );

  it("(d) gives 1 or more misses for a persona with a different goal", async () => {
    const id = "impatient-arrival-time";
    const { recording } = await goodRecording(id);
    const replay = await replayCallerCall({ ...personaOf(id), goal: "Get a refund for your order 1042." }, recording);
    expect(replay.misses.length).toBeGreaterThanOrEqual(1);
    expect(replay.misses[0]?.model).toBe(DEFAULT_CALLER_MODEL);
    expect(replay.run.end).toBe("caller_problem");
  });

  it("(d) gives 1 or more misses for a different callerModel", async () => {
    const id = "impatient-arrival-time";
    const { recording } = await goodRecording(id);
    const replay = await replayCallerCall(personaOf(id), recording, { callerModel: "openai/gpt-oss-120b" });
    expect(replay.misses.length).toBeGreaterThanOrEqual(1);
    expect(replay.misses[0]?.model).toBe("openai/gpt-oss-120b");
  });

  it("(h) throws for a recording of a different persona", async () => {
    const { recording } = await goodRecording("impatient-arrival-time");
    await expect(replayCallerCall(personaOf("changes-order-second-id"), recording)).rejects.toThrow(
      'The recording is for persona "impatient-arrival-time"',
    );
  });
});

describe("caller recording files", () => {
  it("has the caller recording directory caller-recordings of the package, and the adapter name replay-caller", () => {
    const packageDir = fileURLToPath(new URL("../..", import.meta.url));
    expect(path.relative(packageDir, DEFAULT_CALLER_RECORDINGS_DIR)).toBe("caller-recordings");
    expect(REPLAY_CALLER_ADAPTER_NAME).toBe("replay-caller");
    expect(callerRecordingFileFor("impatient-arrival-time.json", "/tmp/x")).toBe(
      path.join("/tmp/x", "impatient-arrival-time.json"),
    );
    expect(() => callerRecordingFileFor("../impatient-arrival-time.json")).toThrow();
  });

  it(
    "(e) passes serializeRecording and parseRecording, and writeRecording then readRecording gives the same recording",
    async () => {
      const dir = await tempDir();
      for (const id of PERSONA_IDS) {
        const { recording } = await goodRecording(id);
        const parsed = parseRecording(JSON.parse(serializeRecording(recording)));
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          expect(parsed.recording).toEqual(recording);
        }
        const file = callerRecordingFileFor(personaFiles[id] ?? "", dir);
        expect(file).toBe(path.join(dir, `${id}.json`));
        await writeRecording(file, recording);
        await expect(readRecording(file)).resolves.toEqual(recording);
      }
    },
    MANY_CALLS_MS,
  );

  it(
    "recordCallsToDir writes one recording for each persona with a script, and each file replays with 0 misses",
    async () => {
      const dir = await tempDir();
      await recordCallsToDir({ callerRecordingsDir: dir, scripts: GOOD_CALL_SCRIPTS });
      expect((await readdir(dir)).sort()).toEqual(PERSONA_IDS.map((id) => `${id}.json`));
      for (const id of PERSONA_IDS) {
        const recording = await readRecording(path.join(dir, `${id}.json`));
        expect(recording).not.toBeNull();
        if (recording !== null) {
          const replay = await replayCallerCall(personaOf(id), recording);
          expect(replay.misses).toEqual([]);
          expect(replay.run.end).toBe("caller_done");
        }
      }
    },
    MANY_CALLS_MS,
  );
});
