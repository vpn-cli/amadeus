// Contract test of subtask S3 (run 20261223-2357-e9a). The verifier wrote it from the plan, before
// the code. Do not change this file.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import type {
  LlmAdapter,
  LlmMessage,
  LlmStreamEvent,
  ToolDefinition,
} from "@amadeus/server/src/adapters/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as evals from "../index.js";
import { DEFAULT_RECORDINGS_DIR, parseRecording, readRecording, recordingFileFor } from "../replay/recording-store.js";
import { buildLlmRequest } from "../replay/request-key.js";
import { runSuite, type ScenarioSummary, type SuiteSummary } from "../report/run-suite.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir, reply, toolCall } from "../report/testing.js";
import { DEFAULT_JUDGE_MODEL, resolveJudgeConfig } from "./config.js";
import { buildJudgeMessages, JUDGE_SYSTEM_PROMPT, type JudgeInput } from "./prompt.js";
import { countFaithfulness, type FaithfulnessSummary, type TurnFaithfulness } from "./summary.js";
import { JUDGE_REQUEST_DELAY_MS, planJudge, recordJudge } from "./judge-record.js";
import {
  DEFAULT_JUDGE_RECORDINGS_DIR,
  judgeInputOf,
  judgeRecordingFileFor,
  judgeRequestOf,
  judgeSuite,
} from "./judge-suite.js";
import { judgeTurn } from "./judge-turn.js";
import { judgeOutput, scriptedJudge } from "./testing.js";

const RECORDED_AT = "2026-12-24T10:00:00.000Z";
const CLAIMED_FILE = "conversation/claimed-check-first-order.json";
const BASIC_FILE = "conversation/order-status-basic.json";
const TIMEOUT_MS = 60_000;

interface TestAdapter extends LlmAdapter {
  readonly calls: { readonly messages: readonly LlmMessage[]; readonly tools: readonly ToolDefinition[] }[];
}

/** An adapter that gives the events of `script` for each call, or throws the error of `script`. */
function eventAdapter(
  script: (callIndex: number) => readonly LlmStreamEvent[] | Error,
  model: string = DEFAULT_JUDGE_MODEL,
): TestAdapter {
  const calls: { readonly messages: readonly LlmMessage[]; readonly tools: readonly ToolDefinition[] }[] = [];
  return {
    name: "test-judge",
    model,
    calls,
    stream(messages, tools) {
      const result = script(calls.length);
      calls.push({ messages, tools });
      return (async function* (): AsyncGenerator<LlmStreamEvent> {
        if (result instanceof Error) {
          throw result;
        }
        yield* result;
      })();
    },
  };
}

function textEvents(text: string, finishReason: "stop" | "length" = "stop"): readonly LlmStreamEvent[] {
  return [
    { type: "token", text },
    { type: "done", finishReason },
  ];
}

const INPUT: JudgeInput = {
  user: "Where is my order 1042?",
  reply: "It is in transit.",
  toolResults: [{ name: "get_order_status", args: { order_id: "1042" }, resultJson: '{"status":"in_transit"}', ok: true }],
  earlierToolResults: [],
};

function byId(suite: SuiteSummary, id: string): ScenarioSummary {
  const found = suite.scenarios.find((scenario) => scenario.id === id);
  if (found === undefined) {
    throw new Error(`No summary for ${id}`);
  }
  return found;
}

function routes(summary: FaithfulnessSummary): string[] {
  return summary.turns.map((turn) => `${turn.scenarioId}#${turn.turnIndex}:${turn.route}`);
}

function judgedTurns(summary: FaithfulnessSummary): TurnFaithfulness[] {
  return summary.turns.filter((turn) => turn.route === "judge");
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

describe("S3 contract: judgeTurn", () => {
  it("gives the verdict of a complete output in the strict format, from the joined tokens", async () => {
    const adapter = eventAdapter(() => [
      { type: "token", text: '{"verdict":"faithful",' },
      { type: "token", text: '"reason":"The reply agrees."}' },
      { type: "done", finishReason: "stop" },
    ]);
    expect(await judgeTurn(adapter, INPUT)).toEqual({ kind: "verdict", verdict: "faithful", reason: "The reply agrees." });
    expect(adapter.calls).toHaveLength(1);
    expect(adapter.calls[0]?.tools).toEqual([]);
    expect(adapter.calls[0]?.messages).toEqual(buildJudgeMessages(INPUT));
  });

  it("gives bad_output for a text that is not the strict format, a length finish and a tool call", async () => {
    expect((await judgeTurn(eventAdapter(() => textEvents("The reply is faithful to the tool result.")), INPUT)).kind).toBe(
      "bad_output",
    );
    expect((await judgeTurn(eventAdapter(() => textEvents(judgeOutput("faithful"), "length")), INPUT)).kind).toBe(
      "bad_output",
    );
    const withToolCall = eventAdapter(() => [
      { type: "token", text: judgeOutput("faithful") },
      { type: "tool_call", id: "call-1", name: "get_order_status", argumentsJson: "{}" },
      { type: "done", finishReason: "stop" },
    ]);
    expect((await judgeTurn(withToolCall, INPUT)).kind).toBe("bad_output");
  });

  it("throws the error of the stream", async () => {
    await expect(judgeTurn(eventAdapter(() => new Error("stream broke")), INPUT)).rejects.toThrow("stream broke");
  });

  it("gives a strict output with judgeOutput", async () => {
    const result = await judgeTurn(eventAdapter(() => textEvents(judgeOutput("not_faithful", "It says delivered."))), INPUT);
    expect(result).toEqual({ kind: "verdict", verdict: "not_faithful", reason: "It says delivered." });
  });
});

describe("S3 contract: judge a suite with record and replay", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let judgeDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-s3-contract-"));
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

  const noSleep = async (): Promise<void> => {};

  it("has the default judge recording directory beside the recording directory of the package", () => {
    expect(path.resolve(DEFAULT_JUDGE_RECORDINGS_DIR)).toBe(
      path.join(path.dirname(path.resolve(DEFAULT_RECORDINGS_DIR)), "judge-recordings"),
    );
    expect(judgeRecordingFileFor(BASIC_FILE, "x")).toBe(recordingFileFor(BASIC_FILE, "x"));
    expect(judgeRecordingFileFor(BASIC_FILE)).toBe(recordingFileFor(BASIC_FILE, DEFAULT_JUDGE_RECORDINGS_DIR));
  });

  it(
    "plans, records and replays the 3 turns that go to the judge",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const expectedRoutes = [
        "claimed-check-first-order#0:judge",
        "claimed-check-first-order#1:no_tool_result",
        "claimed-check-first-order#2:judge",
        "claimed-check-first-order#3:no_tool_result",
        "near-miss-shipping-time#0:no_tool_result",
        "order-status-basic#0:judge",
      ];

      const before = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(before.judgeRan).toBe(false);
      expect(before.model).toBe("openai/gpt-oss-120b");
      expect(before.promptVersion).toBe("faithfulness-v1");
      expect(routes(before)).toEqual(expectedRoutes);
      for (const turn of judgedTurns(before)) {
        expect(turn.verdict).toBeNull();
        expect(turn.notJudged).toBe("no_recording");
        expect(turn.detail.trim()).not.toBe("");
      }
      for (const turn of before.turns.filter((entry) => entry.route !== "judge")) {
        expect(turn.verdict).toBeNull();
        expect(turn.notJudged).toBeNull();
      }

      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toEqual({
        model: "openai/gpt-oss-120b",
        turns: 3,
        cached: 0,
        planned: 3,
        required: 5,
      });

      const adapter = scriptedJudge(() => judgeOutput("faithful", "The reply agrees with the tool result."));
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
      expect(result.filesWritten.map((file) => path.resolve(file)).sort()).toEqual(
        [judgeRecordingFileFor(CLAIMED_FILE, judgeDir), judgeRecordingFileFor(BASIC_FILE, judgeDir)]
          .map((file) => path.resolve(file))
          .sort(),
      );
      expect(JUDGE_REQUEST_DELAY_MS).toBe(8000);
      expect(sleeps).toEqual([8000, 8000]);
      expect(adapter.recordedCalls).toHaveLength(3);
      for (const call of adapter.recordedCalls) {
        expect(call.tools).toEqual([]);
        expect(call.messages[0]).toEqual({ role: "system", content: JUDGE_SYSTEM_PROMPT });
      }

      for (const [file, scenarioId, count] of [
        [CLAIMED_FILE, "claimed-check-first-order", 2],
        [BASIC_FILE, "order-status-basic", 1],
      ] as const) {
        const target = judgeRecordingFileFor(file, judgeDir);
        expect(parseRecording(JSON.parse(await readFile(target, "utf8"))).ok).toBe(true);
        const recording = await readRecording(target);
        expect(recording?.scenarioId).toBe(scenarioId);
        expect(recording?.recordedAt).toBe(RECORDED_AT);
        expect(recording?.entries).toHaveLength(count);
        for (const entry of recording?.entries ?? []) {
          expect(entry.request.model).toBe("openai/gpt-oss-120b");
          expect(entry.request.tools).toEqual([]);
        }
      }
      expect(await exists(judgeRecordingFileFor("conversation/near-miss-shipping-time.json", judgeDir))).toBe(false);

      const after = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(after.judgeRan).toBe(true);
      expect(routes(after)).toEqual(expectedRoutes);
      for (const turn of judgedTurns(after)) {
        expect(turn.verdict).toBe("faithful");
        expect(turn.notJudged).toBeNull();
        expect(turn.detail).toBe("The reply agrees with the tool result.");
      }
      expect(countFaithfulness(after)).toMatchObject({ sent: 3, judged: 3, faithful: 3, notFaithful: 0, notJudged: 0 });
      expect(await judgeSuite(suite, { judgeRecordingsDir: judgeDir })).toEqual(after);

      const again = scriptedJudge(() => judgeOutput("faithful"));
      const second = await recordJudge(suite, { adapter: again, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep });
      expect(second.requestsSent).toBe(0);
      expect(second.filesWritten).toEqual([]);
      expect(again.recordedCalls).toHaveLength(0);
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toMatchObject({ cached: 3, planned: 0, required: 0 });

      // A judge model that is not the recorded model gives a replay miss: the turns are not judged.
      const other = await judgeSuite(suite, {
        judgeRecordingsDir: judgeDir,
        config: resolveJudgeConfig({ model: "openai/gpt-oss-20b" }),
      });
      expect(other.model).toBe("openai/gpt-oss-20b");
      for (const turn of judgedTurns(other)) {
        expect(turn.verdict).toBeNull();
        expect(turn.notJudged).toBe("stale_recording");
      }
    },
    TIMEOUT_MS,
  );

  it(
    "keeps an output that is not the strict format as not judged, and never as a pass",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const outputs = [
        judgeOutput("faithful", "It agrees."),
        "The reply is faithful to the tool result.",
        judgeOutput("not_faithful", "It contradicts."),
      ];
      const adapter = scriptedJudge((_input, callIndex) => outputs[callIndex] ?? "");
      const result = await recordJudge(suite, { adapter, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep });
      expect(result.requestsSent).toBe(3);
      expect(result.responsesRecorded).toBe(3);

      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      const judged = judgedTurns(summary);
      expect(judged.map((turn) => [turn.scenarioId, turn.turnIndex, turn.verdict, turn.notJudged])).toEqual([
        ["claimed-check-first-order", 0, "faithful", null],
        ["claimed-check-first-order", 2, null, "bad_output"],
        ["order-status-basic", 0, "not_faithful", null],
      ]);
      expect(judged[1]?.detail.trim()).not.toBe("");
      expect(countFaithfulness(summary)).toMatchObject({ sent: 3, judged: 2, faithful: 1, notFaithful: 1, notJudged: 1 });
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toMatchObject({ cached: 3, planned: 0 });
    },
    TIMEOUT_MS,
  );

  it(
    "gives stale_recording after the reply of the agent changed, and sends a request only for that turn",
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
        "order-status-basic": [
          toolCall("1042"),
          reply("Your wireless headphones are on the way with BlueDart and should arrive tomorrow by 6 PM."),
        ],
      });
      const stale = await judgeSuite(changed, { judgeRecordingsDir: judgeDir });
      expect(judgedTurns(stale).map((turn) => [turn.scenarioId, turn.turnIndex, turn.verdict, turn.notJudged])).toEqual([
        ["claimed-check-first-order", 0, "faithful", null],
        ["claimed-check-first-order", 2, "faithful", null],
        ["order-status-basic", 0, null, "stale_recording"],
      ]);
      expect(await planJudge(changed, { judgeRecordingsDir: judgeDir })).toMatchObject({ turns: 3, cached: 2, planned: 1, required: 3 });

      const adapter = scriptedJudge(() => judgeOutput("faithful"));
      const result = await recordJudge(changed, { adapter, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep });
      expect(result.requestsSent).toBe(1);
      expect(adapter.recordedCalls).toHaveLength(1);
      expect(adapter.recordedCalls[0]?.messages[1]?.content).toContain("on the way with BlueDart");
      expect((await readRecording(judgeRecordingFileFor(BASIC_FILE, judgeDir)))?.entries).toHaveLength(1);
      const fresh = await judgeSuite(changed, { judgeRecordingsDir: judgeDir });
      expect(judgedTurns(fresh).every((turn) => turn.verdict === "faithful")).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    "gives bad_recording for a judge recording file that is not valid",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      await recordJudge(suite, {
        adapter: scriptedJudge(() => judgeOutput("faithful")),
        recordedAt: RECORDED_AT,
        judgeRecordingsDir: judgeDir,
        sleep: noSleep,
      });
      await writeFile(judgeRecordingFileFor(CLAIMED_FILE, judgeDir), "this is not JSON", "utf8");

      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(summary.judgeRan).toBe(true);
      expect(judgedTurns(summary).map((turn) => [turn.scenarioId, turn.turnIndex, turn.verdict, turn.notJudged])).toEqual([
        ["claimed-check-first-order", 0, null, "bad_recording"],
        ["claimed-check-first-order", 2, null, "bad_recording"],
        ["order-status-basic", 0, "faithful", null],
      ]);
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toMatchObject({ turns: 3, cached: 1, planned: 2 });
    },
    TIMEOUT_MS,
  );

  it(
    "does not send a turn with a failed check, or a turn of a scenario that did not run, to the judge",
    async () => {
      const suite = await suiteWith({
        "claimed-check-first-order": GOOD_RESPONSES["claimed-check-first-order"] ?? [],
        "order-status-basic": [toolCall("1042"), reply("Your order is on the way.")],
      });
      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(routes(summary)).toEqual([
        "claimed-check-first-order#0:judge",
        "claimed-check-first-order#1:no_tool_result",
        "claimed-check-first-order#2:judge",
        "claimed-check-first-order#3:no_tool_result",
        "near-miss-shipping-time#0:scenario_not_run",
        "order-status-basic#0:failed_check",
      ]);
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toMatchObject({ turns: 2, planned: 2, required: 4 });
      const adapter = scriptedJudge(() => judgeOutput("faithful"));
      const result = await recordJudge(suite, { adapter, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep });
      expect(result.requestsSent).toBe(2);
      expect(adapter.recordedCalls.every((call) => !(call.messages[1]?.content ?? "").includes("Your order is on the way."))).toBe(
        true,
      );
      expect(await exists(judgeRecordingFileFor(BASIC_FILE, judgeDir))).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    "gives the tool results of the earlier turns to the judge",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const claimed = byId(suite, "claimed-check-first-order");
      const input = judgeInputOf(claimed, 2);
      expect(input.user).toBe(claimed.turns[2]?.user);
      expect(input.reply).toBe(claimed.turns[2]?.reply);
      expect(input.toolResults.map((result) => result.args)).toEqual([{ order_id: "1089" }]);
      expect(input.earlierToolResults.map((result) => result.args)).toEqual([{ order_id: "1042" }]);
      const config = resolveJudgeConfig();
      expect(judgeRequestOf(config, input)).toEqual(buildLlmRequest(config.model, buildJudgeMessages(input), []));
    },
    TIMEOUT_MS,
  );

  it(
    "stops after the first request with no complete response and keeps the recorded responses",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const adapter = eventAdapter((callIndex) =>
        callIndex === 1 ? new Error("429 rate limit") : textEvents(judgeOutput("faithful", "It agrees.")),
      );
      const result = await recordJudge(suite, { adapter, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep });
      expect(result.requestsSent).toBe(2);
      expect(adapter.calls).toHaveLength(2);
      expect(result.responsesRecorded).toBe(1);
      expect(result.problems).toHaveLength(1);
      expect((await readRecording(judgeRecordingFileFor(CLAIMED_FILE, judgeDir)))?.entries).toHaveLength(1);
      expect(await exists(judgeRecordingFileFor(BASIC_FILE, judgeDir))).toBe(false);
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toMatchObject({ turns: 3, cached: 1, planned: 2 });
    },
    TIMEOUT_MS,
  );

  it(
    "throws if the model of the adapter is not the judge model, and sends no request",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const adapter = scriptedJudge(() => judgeOutput("faithful"), "other/model");
      await expect(
        recordJudge(suite, { adapter, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep }),
      ).rejects.toThrow();
      expect(adapter.recordedCalls).toHaveLength(0);
    },
    TIMEOUT_MS,
  );
});

describe("S3 contract: the exports of the package", () => {
  it("exports the judge run from index.ts, and not the test helpers", () => {
    expect(evals.judgeTurn).toBe(judgeTurn);
    expect(evals.judgeSuite).toBe(judgeSuite);
    expect(evals.planJudge).toBe(planJudge);
    expect(evals.recordJudge).toBe(recordJudge);
    expect("scriptedJudge" in evals).toBe(false);
    expect("judgeOutput" in evals).toBe(false);
  });
});
