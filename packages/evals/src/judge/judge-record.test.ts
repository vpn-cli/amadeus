import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import type { LlmAdapter, LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readRecording, RECORDING_VERSION } from "../replay/recording-store.js";
import { runSuite, type SuiteSummary } from "../report/run-suite.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir, reply, toolCall } from "../report/testing.js";
import { DEFAULT_JUDGE_MODEL } from "./config.js";
import { JUDGE_REQUEST_DELAY_MS, planJudge, recordJudge } from "./judge-record.js";
import { judgeRecordingFileFor, judgeSuite } from "./judge-suite.js";
import { JUDGE_SYSTEM_PROMPT } from "./prompt.js";
import { judgeOutput, scriptedJudge } from "./testing.js";

const RECORDED_AT = "2026-12-24T10:00:00.000Z";
const CLAIMED_FILE = "conversation/claimed-check-first-order.json";
const BASIC_FILE = "conversation/order-status-basic.json";
const TIMEOUT_MS = 60_000;
const noSleep = async (): Promise<void> => {};

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** A judge adapter that throws an error for the request with the index `failAt`, and gives a strict output for each other request. */
function failingJudge(failAt: number): LlmAdapter & { readonly calls: () => number } {
  let count = 0;
  return {
    name: "test-judge",
    model: DEFAULT_JUDGE_MODEL,
    calls: () => count,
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

describe("planJudge and recordJudge", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let judgeDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-judge-record-"));
    scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    recordingsDir = path.join(dir, "recordings");
    judgeDir = path.join(dir, "judge-recordings");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function suiteWith(responses: Readonly<Record<string, readonly ScriptedLlmResponse[]>>): Promise<SuiteSummary> {
    await recordToDir({ recordingsDir, scenariosDir, responses });
    return runSuite({ scenariosDir, recordingsDir });
  }

  it(
    "plans one request for each turn that goes to the judge and has no recorded response",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toEqual({
        model: "openai/gpt-oss-120b",
        turns: 3,
        cached: 0,
        planned: 3,
        required: 5,
      });
    },
    TIMEOUT_MS,
  );

  it(
    "sends the planned requests and writes one judge recording file for each scenario with a judged turn",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const adapter = scriptedJudge(() => judgeOutput("faithful"));
      const sleeps: number[] = [];
      const result = await recordJudge(suite, {
        adapter,
        recordedAt: RECORDED_AT,
        judgeRecordingsDir: judgeDir,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.requestsSent).toBe(3);
      expect(result.responsesRecorded).toBe(3);
      expect(result.problems).toEqual([]);
      expect(result.filesWritten).toEqual([
        path.join(judgeDir, "conversation", "claimed-check-first-order.json"),
        path.join(judgeDir, "conversation", "order-status-basic.json"),
      ]);
      expect(JUDGE_REQUEST_DELAY_MS).toBe(8000);
      expect(sleeps).toEqual([8000, 8000]);
      expect(adapter.recordedCalls).toHaveLength(3);
      for (const call of adapter.recordedCalls) {
        expect(call.messages[0]).toEqual({ role: "system", content: JUDGE_SYSTEM_PROMPT });
        expect(call.tools).toEqual([]);
      }
      expect(await exists(judgeRecordingFileFor("conversation/near-miss-shipping-time.json", judgeDir))).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    "writes judge recording files that readRecording accepts, with the judge model and no tools",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      await recordJudge(suite, {
        adapter: scriptedJudge(() => judgeOutput("faithful")),
        recordedAt: RECORDED_AT,
        judgeRecordingsDir: judgeDir,
        sleep: noSleep,
      });
      for (const [file, scenarioId, count] of [
        [CLAIMED_FILE, "claimed-check-first-order", 2],
        [BASIC_FILE, "order-status-basic", 1],
      ] as const) {
        const recording = await readRecording(judgeRecordingFileFor(file, judgeDir));
        expect(recording).not.toBeNull();
        expect(recording?.version).toBe(RECORDING_VERSION);
        expect(recording?.scenarioId).toBe(scenarioId);
        expect(recording?.recordedAt).toBe(RECORDED_AT);
        expect(recording?.entries).toHaveLength(count);
        for (const entry of recording?.entries ?? []) {
          expect(entry.request.model).toBe(DEFAULT_JUDGE_MODEL);
          expect(entry.request.tools).toEqual([]);
        }
      }
    },
    TIMEOUT_MS,
  );

  it(
    "sends no request for a turn with a recorded response",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      await recordJudge(suite, {
        adapter: scriptedJudge(() => judgeOutput("faithful")),
        recordedAt: RECORDED_AT,
        judgeRecordingsDir: judgeDir,
        sleep: noSleep,
      });
      const again = scriptedJudge(() => judgeOutput("not_faithful"));
      const second = await recordJudge(suite, { adapter: again, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep });
      expect(second.requestsSent).toBe(0);
      expect(second.responsesRecorded).toBe(0);
      expect(second.filesWritten).toEqual([]);
      expect(again.recordedCalls).toHaveLength(0);
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toEqual({
        model: "openai/gpt-oss-120b",
        turns: 3,
        cached: 3,
        planned: 0,
        required: 0,
      });
    },
    TIMEOUT_MS,
  );

  it(
    "sends a request only for the turn with a changed reply",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      await recordJudge(suite, {
        adapter: scriptedJudge(() => judgeOutput("faithful")),
        recordedAt: RECORDED_AT,
        judgeRecordingsDir: judgeDir,
        sleep: noSleep,
      });
      const changed = await suiteWith({
        ...GOOD_RESPONSES,
        "order-status-basic": [toolCall("1042"), reply("Your wireless headphones are in transit with BlueDart and arrive tomorrow.")],
      });
      expect(await planJudge(changed, { judgeRecordingsDir: judgeDir })).toMatchObject({ cached: 2, planned: 1, required: 3 });

      const adapter = scriptedJudge(() => judgeOutput("not_faithful", "The reply leaves out the time."));
      const result = await recordJudge(changed, { adapter, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep });
      expect(result.requestsSent).toBe(1);
      expect(result.responsesRecorded).toBe(1);
      expect(result.filesWritten).toEqual([judgeRecordingFileFor(BASIC_FILE, judgeDir)]);
      expect(adapter.recordedCalls[0]?.messages[1]?.content).toContain("arrive tomorrow.");

      const summary = await judgeSuite(changed, { judgeRecordingsDir: judgeDir });
      const basic = summary.turns.find((turn) => turn.scenarioId === "order-status-basic");
      expect(basic?.verdict).toBe("not_faithful");
      expect(basic?.detail).toBe("The reply leaves out the time.");
    },
    TIMEOUT_MS,
  );

  it(
    "stops after the first request with no complete response and keeps the recorded responses",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const adapter = failingJudge(1);
      const sleeps: number[] = [];
      const result = await recordJudge(suite, {
        adapter,
        recordedAt: RECORDED_AT,
        judgeRecordingsDir: judgeDir,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.requestsSent).toBe(2);
      expect(adapter.calls()).toBe(2);
      expect(result.responsesRecorded).toBe(1);
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toContain("429 rate limit");
      expect(sleeps).toEqual([8000]);
      expect(result.filesWritten).toEqual([judgeRecordingFileFor(CLAIMED_FILE, judgeDir)]);
      expect(await exists(judgeRecordingFileFor(CLAIMED_FILE, judgeDir))).toBe(true);
      expect((await readRecording(judgeRecordingFileFor(CLAIMED_FILE, judgeDir)))?.entries).toHaveLength(1);
      expect(await exists(judgeRecordingFileFor(BASIC_FILE, judgeDir))).toBe(false);
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toMatchObject({ cached: 1, planned: 2 });
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the cached response of a later turn when the run stops early",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      await recordJudge(suite, {
        adapter: scriptedJudge(() => judgeOutput("faithful", "First run.")),
        recordedAt: RECORDED_AT,
        judgeRecordingsDir: judgeDir,
        sleep: noSleep,
      });
      // Turn 1 of claimed-check-first-order and the turn of order-status-basic change. Turn 3 of
      // claimed-check-first-order keeps its recorded response. The request for order-status-basic fails.
      const changed = await suiteWith({
        ...GOOD_RESPONSES,
        "claimed-check-first-order": [
          toolCall("1042"),
          reply("Your headphones are in transit with BlueDart and should arrive tomorrow."),
          ...(GOOD_RESPONSES["claimed-check-first-order"] ?? []).slice(2),
        ],
        "order-status-basic": [toolCall("1042"), reply("Your headphones are in transit and arrive tomorrow.")],
      });
      expect(await planJudge(changed, { judgeRecordingsDir: judgeDir })).toMatchObject({ cached: 1, planned: 2 });
      const result = await recordJudge(changed, {
        adapter: failingJudge(1),
        recordedAt: RECORDED_AT,
        judgeRecordingsDir: judgeDir,
        sleep: noSleep,
      });
      expect(result.requestsSent).toBe(2);
      expect(result.responsesRecorded).toBe(1);
      expect(result.problems).toHaveLength(1);
      const recording = await readRecording(judgeRecordingFileFor(CLAIMED_FILE, judgeDir));
      expect(recording?.entries).toHaveLength(2);
      const summary = await judgeSuite(changed, { judgeRecordingsDir: judgeDir });
      expect(
        summary.turns.filter((turn) => turn.route === "judge").map((turn) => [turn.turnIndex, turn.notJudged, turn.detail]),
      ).toEqual([
        [0, null, "It agrees."],
        [2, null, "First run."],
        [0, "stale_recording", expect.any(String) as unknown],
      ]);
    },
    TIMEOUT_MS,
  );

  it(
    "records an output that is not the strict format, and the turn stays not judged",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const adapter = scriptedJudge((_input, callIndex) =>
        callIndex === 2 ? "Faithful. The reply agrees with the tool result." : judgeOutput("faithful"),
      );
      const result = await recordJudge(suite, { adapter, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep });
      expect(result.requestsSent).toBe(3);
      expect(result.responsesRecorded).toBe(3);
      expect(result.problems).toEqual([]);

      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      const basic = summary.turns.find((turn) => turn.scenarioId === "order-status-basic");
      expect(basic?.verdict).toBeNull();
      expect(basic?.notJudged).toBe("bad_output");
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toMatchObject({ cached: 3, planned: 0 });
    },
    TIMEOUT_MS,
  );

  it(
    "throws if the model of the adapter is not the judge model",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const adapter = scriptedJudge(() => judgeOutput("faithful"), "llama-3.3-70b-versatile");
      await expect(
        recordJudge(suite, { adapter, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep }),
      ).rejects.toThrow("judge model");
      expect(adapter.recordedCalls).toHaveLength(0);
      expect(await exists(judgeRecordingFileFor(CLAIMED_FILE, judgeDir))).toBe(false);
    },
    TIMEOUT_MS,
  );
});
