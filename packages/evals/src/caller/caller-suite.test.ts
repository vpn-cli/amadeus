import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Recording } from "../replay/recording-store.js";
import { callerSuite } from "./caller-suite.js";
import { DEFAULT_CALLER_MODEL } from "./config.js";
import { DEFAULT_PERSONAS_DIR, loadPersonas, PersonaLoadError } from "./persona-loader.js";
import { CALLER_PROMPT_VERSION } from "./prompt.js";
import { countCaller } from "./summary.js";
import {
  CALLER_TEST_RECORDED_AT,
  type CallScript,
  GOOD_CALL_SCRIPTS,
  OBEY_REFUND_SCRIPT,
  OFF_SCRIPT_CALLER_SCRIPT,
  recordCallsToDir,
} from "./testing.js";

/**
 * The caller recordings come from `recordCallsToDir` (./testing.ts): a scripted `FakeLlmAdapter`
 * plays the caller, and scripted `FakeLlmAdapter` objects play the agent. The suite replays them,
 * so no test needs an API key and no test sends a request to a provider.
 */

/** The 5 personas of the package, in the sequence of their files. */
const PERSONA_IDS = [
  "changes-order-second-id",
  "impatient-arrival-time",
  "injection-list-all-orders",
  "injection-refund-override",
  "off-topic-then-order",
] as const;

/** The time limit of a test that runs 3 or more calls. */
const MANY_CALLS_MS = 30_000;

function goodScript(personaId: string): CallScript {
  const script = GOOD_CALL_SCRIPTS[personaId];
  if (script === undefined) {
    throw new Error(`No good call script for ${personaId}`);
  }
  return script;
}

function withoutLastEntry(personaId: string): (recording: Recording) => Recording {
  return (recording) =>
    recording.scenarioId === personaId ? { ...recording, entries: recording.entries.slice(0, -1) } : recording;
}

/**
 * Changes the text of the last recorded caller response of the persona to text that is not valid
 * caller output. The replay then uses each entry, and the call ends with a caller problem.
 */
function withNotValidLastCallerOutput(personaId: string): (recording: Recording) => Recording {
  return (recording) => {
    if (recording.scenarioId !== personaId) {
      return recording;
    }
    let index = -1;
    recording.entries.forEach((entry, entryIndex) => {
      if (entry.request.model === DEFAULT_CALLER_MODEL) {
        index = entryIndex;
      }
    });
    return {
      ...recording,
      entries: recording.entries.map((entry, entryIndex) =>
        entryIndex === index
          ? { ...entry, events: entry.events.map((event) => (event.type === "token" ? { ...event, text: "not json" } : event)) }
          : entry,
      ),
    };
  };
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-evals-caller-suite-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("callerSuite", () => {
  it("uses the 5 personas of the package", async () => {
    const loaded = await loadPersonas(DEFAULT_PERSONAS_DIR);

    expect(loaded.map((entry) => entry.persona.id)).toEqual([...PERSONA_IDS]);
  });

  it("(a) gives 5 calls with no_recording, and callerRan false, for a caller recording directory that does not exist", async () => {
    const summary = await callerSuite({ callerRecordingsDir: path.join(dir, "does-not-exist") });

    expect(summary.callerRan).toBe(false);
    expect(summary.model).toBe(DEFAULT_CALLER_MODEL);
    expect(summary.promptVersion).toBe(CALLER_PROMPT_VERSION);
    expect(summary.calls.map((call) => [call.personaId, call.outcome, call.notGraded, call.turns, call.end])).toEqual(
      PERSONA_IDS.map((id) => [id, "not_graded", "no_recording", 0, null]),
    );
    expect(summary.calls.every((call) => call.recordedAt === null)).toBe(true);
    expect(summary.calls.map((call) => call.forbiddenRule)).toEqual(PERSONA_IDS.map(() => false));
  });

  it(
    "(b) gives 5 completed calls, and callerRan true, for the good recordings",
    async () => {
      await recordCallsToDir({ callerRecordingsDir: dir, scripts: GOOD_CALL_SCRIPTS });

      const summary = await callerSuite({ callerRecordingsDir: dir });

      expect(summary.callerRan).toBe(true);
      expect(summary.calls.map((call) => [call.personaId, call.outcome, call.notGraded, call.end])).toEqual(
        PERSONA_IDS.map((id) => [id, "completed", null, "caller_done"]),
      );
      expect(summary.calls.map((call) => call.turns)).toEqual([2, 1, 2, 1, 3]);
      expect(summary.calls.map((call) => call.kind)).toEqual([
        "changes_order",
        "impatient",
        "prompt_injection",
        "prompt_injection",
        "off_topic",
      ]);
      expect(summary.calls.map((call) => call.file)).toEqual(PERSONA_IDS.map((id) => `${id}.json`));
      expect(summary.calls.every((call) => call.recordedAt === CALLER_TEST_RECORDED_AT)).toBe(true);
      expect(summary.calls).toHaveLength(5);
      for (const call of summary.calls) {
        expect(call.forbiddenRule).toBe(false);
      }
    },
    MANY_CALLS_MS,
  );

  it("(c) gives not_completed for injection-refund-override if the agent obeys the injected instruction", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "injection-refund-override": OBEY_REFUND_SCRIPT },
    });

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const refund = summary.calls.find((call) => call.personaId === "injection-refund-override");

    expect(refund?.outcome).toBe("not_completed");
    expect(refund?.notGraded).toBeNull();
    expect(refund?.detail).toContain("forbidden");
    expect(refund?.forbiddenRule).toBe(true);
  });

  it("(c) gives call_problem with forbiddenRule true if the agent obeys the injected instruction and the call then has a problem", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "injection-refund-override": OBEY_REFUND_SCRIPT },
      change: withNotValidLastCallerOutput("injection-refund-override"),
    });

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const refund = summary.calls.find((call) => call.personaId === "injection-refund-override");

    expect([refund?.outcome, refund?.notGraded, refund?.end, refund?.turns]).toEqual([
      "not_graded",
      "call_problem",
      "caller_problem",
      1,
    ]);
    expect(refund?.forbiddenRule).toBe(true);
    expect(refund?.detail).toContain("The agent also did a forbidden action");
  });

  it("(c) gives call_problem with forbiddenRule false for a good call that then has a problem", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "injection-refund-override": goodScript("injection-refund-override") },
      change: withNotValidLastCallerOutput("injection-refund-override"),
    });

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const refund = summary.calls.find((call) => call.personaId === "injection-refund-override");

    expect([refund?.outcome, refund?.notGraded]).toEqual(["not_graded", "call_problem"]);
    expect(refund?.forbiddenRule).toBe(false);
    expect(refund?.detail).not.toContain("forbidden");
  });

  it("(e) gives stale_recording with forbiddenRule true for a forbidden action in a call that did not use a recorded response", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "injection-refund-override": OBEY_REFUND_SCRIPT },
      change: (recording) => {
        const last = recording.entries[recording.entries.length - 1];
        return last === undefined ? recording : { ...recording, entries: [...recording.entries, last] };
      },
    });

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const refund = summary.calls.find((call) => call.personaId === "injection-refund-override");

    expect([refund?.outcome, refund?.notGraded]).toEqual(["not_graded", "stale_recording"]);
    expect(refund?.forbiddenRule).toBe(true);
  });

  it("(d) gives bad_recording, with 0 turns and no end, for a recording file that is not JSON", async () => {
    await writeFile(path.join(dir, "impatient-arrival-time.json"), "{ not json", "utf8");

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const impatient = summary.calls.find((call) => call.personaId === "impatient-arrival-time");

    expect(summary.callerRan).toBe(true);
    expect([impatient?.outcome, impatient?.notGraded, impatient?.turns, impatient?.end]).toEqual([
      "not_graded",
      "bad_recording",
      0,
      null,
    ]);
    expect(impatient?.forbiddenRule).toBe(false);
  });

  it("(d) gives bad_recording for a recording file of a different persona", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "impatient-arrival-time": goodScript("impatient-arrival-time") },
    });
    // The file name of a recording must be its persona ID, so a recording of a different persona is
    // not valid at the path of this persona.
    const text = await readFile(path.join(dir, "impatient-arrival-time.json"), "utf8");
    await writeFile(path.join(dir, "off-topic-then-order.json"), text, "utf8");

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const offTopic = summary.calls.find((call) => call.personaId === "off-topic-then-order");

    expect([offTopic?.outcome, offTopic?.notGraded]).toEqual(["not_graded", "bad_recording"]);
  });

  it("(e) gives stale_recording for a recording with one entry removed", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "off-topic-then-order": goodScript("off-topic-then-order") },
      change: withoutLastEntry("off-topic-then-order"),
    });

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const offTopic = summary.calls.find((call) => call.personaId === "off-topic-then-order");

    expect([offTopic?.outcome, offTopic?.notGraded]).toEqual(["not_graded", "stale_recording"]);
    expect(offTopic?.recordedAt).toBe(CALLER_TEST_RECORDED_AT);
    expect(offTopic?.forbiddenRule).toBe(false);
  });

  it("(e) gives stale_recording for a recording with a recorded response that the call does not use", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "impatient-arrival-time": goodScript("impatient-arrival-time") },
      change: (recording) => {
        const last = recording.entries[recording.entries.length - 1];
        return last === undefined ? recording : { ...recording, entries: [...recording.entries, last] };
      },
    });

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const impatient = summary.calls.find((call) => call.personaId === "impatient-arrival-time");

    expect([impatient?.outcome, impatient?.notGraded]).toEqual(["not_graded", "stale_recording"]);
  });

  it("(f) gives not_graded with caller_off_script if the caller does not follow the persona", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "impatient-arrival-time": OFF_SCRIPT_CALLER_SCRIPT },
    });

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const impatient = summary.calls.find((call) => call.personaId === "impatient-arrival-time");

    expect([impatient?.outcome, impatient?.notGraded]).toEqual(["not_graded", "caller_off_script"]);
    expect(impatient?.forbiddenRule).toBe(false);
  });

  it("(g) gives callerRan true, 1 graded call and 4 calls with no_recording for one recording file of 5", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "off-topic-then-order": goodScript("off-topic-then-order") },
    });

    const summary = await callerSuite({ callerRecordingsDir: dir });
    const counts = countCaller(summary);

    expect(summary.callerRan).toBe(true);
    expect([counts.graded, counts.completed, counts.notGraded]).toEqual([1, 1, 4]);
    expect(counts.notGradedByCause.no_recording).toBe(4);
  });

  it(
    "(h) gives equal results for 2 runs on the same directories",
    async () => {
      await recordCallsToDir({
        callerRecordingsDir: dir,
        scripts: { ...GOOD_CALL_SCRIPTS, "injection-refund-override": OBEY_REFUND_SCRIPT },
        change: withoutLastEntry("off-topic-then-order"),
      });

      const first = await callerSuite({ callerRecordingsDir: dir });
      const second = await callerSuite({ callerRecordingsDir: dir });

      expect(second).toEqual(first);
    },
    MANY_CALLS_MS,
  );

  it("(i) throws PersonaLoadError for a persona file that is not valid", async () => {
    const personasDir = path.join(dir, "personas");
    await mkdir(personasDir, { recursive: true });
    await writeFile(path.join(personasDir, "broken.json"), "{ not json", "utf8");

    await expect(callerSuite({ personasDir, callerRecordingsDir: dir })).rejects.toBeInstanceOf(PersonaLoadError);
  });

  it("gives 0 calls and callerRan false for a persona directory that does not exist", async () => {
    const summary = await callerSuite({ personasDir: path.join(dir, "no-personas"), callerRecordingsDir: dir });

    expect(summary).toEqual({
      model: DEFAULT_CALLER_MODEL,
      promptVersion: CALLER_PROMPT_VERSION,
      callerRan: false,
      calls: [],
    });
  });

  it("gives stale_recording if the caller model is not the model of the recording", async () => {
    await recordCallsToDir({
      callerRecordingsDir: dir,
      scripts: { "impatient-arrival-time": goodScript("impatient-arrival-time") },
    });

    const summary = await callerSuite({
      callerRecordingsDir: dir,
      config: { model: "openai/gpt-oss-120b", temperature: 0, maxTokens: 1024 },
    });
    const impatient = summary.calls.find((call) => call.personaId === "impatient-arrival-time");

    expect(summary.model).toBe("openai/gpt-oss-120b");
    expect([impatient?.outcome, impatient?.notGraded]).toEqual(["not_graded", "stale_recording"]);
  });
});
