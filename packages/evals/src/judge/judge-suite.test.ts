import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSuite, type ScenarioSummary, type SuiteSummary } from "../report/run-suite.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir, reply, toolCall } from "../report/testing.js";
import { resolveJudgeConfig } from "./config.js";
import { recordJudge } from "./judge-record.js";
import { judgeInputOf, judgeRecordingFileFor, judgeRequestOf, judgeSuite } from "./judge-suite.js";
import { buildJudgeMessages } from "./prompt.js";
import type { FaithfulnessSummary, TurnFaithfulness } from "./summary.js";
import { judgeOutput, scriptedJudge } from "./testing.js";

const RECORDED_AT = "2026-12-24T10:00:00.000Z";
const CLAIMED_FILE = "conversation/claimed-check-first-order.json";
const TIMEOUT_MS = 60_000;
const noSleep = async (): Promise<void> => {};

function routes(summary: FaithfulnessSummary): string[] {
  return summary.turns.map((turn) => `${turn.scenarioId}#${turn.turnIndex}:${turn.route}`);
}

function judged(summary: FaithfulnessSummary): TurnFaithfulness[] {
  return summary.turns.filter((turn) => turn.route === "judge");
}

function results(summary: FaithfulnessSummary): unknown[] {
  return judged(summary).map((turn) => [turn.scenarioId, turn.turnIndex, turn.verdict, turn.notJudged]);
}

function byId(suite: SuiteSummary, id: string): ScenarioSummary {
  const found = suite.scenarios.find((scenario) => scenario.id === id);
  if (found === undefined) {
    throw new Error(`No summary for ${id}`);
  }
  return found;
}

describe("judgeSuite", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let judgeDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-judge-suite-"));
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

  async function recordWith(suite: SuiteSummary, answer: (callIndex: number) => string): Promise<void> {
    const result = await recordJudge(suite, {
      adapter: scriptedJudge((_input, callIndex) => answer(callIndex)),
      recordedAt: RECORDED_AT,
      judgeRecordingsDir: judgeDir,
      sleep: noSleep,
    });
    expect(result.problems).toEqual([]);
  }

  it(
    "tells that the judge was not run if no scenario has a judge recording",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(summary.judgeRan).toBe(false);
      expect(summary.model).toBe("openai/gpt-oss-120b");
      expect(summary.promptVersion).toBe("faithfulness-v1");
      expect(routes(summary)).toEqual([
        "claimed-check-first-order#0:judge",
        "claimed-check-first-order#1:no_tool_result",
        "claimed-check-first-order#2:judge",
        "claimed-check-first-order#3:no_tool_result",
        "near-miss-shipping-time#0:no_tool_result",
        "order-status-basic#0:judge",
      ]);
      const toJudge = judged(summary);
      expect(toJudge).toHaveLength(3);
      for (const turn of toJudge) {
        expect(turn.verdict).toBeNull();
        expect(turn.notJudged).toBe("no_recording");
        expect(turn.detail.trim()).not.toBe("");
      }
      const others = summary.turns.filter((turn) => turn.route !== "judge");
      expect(others).toHaveLength(3);
      for (const turn of others) {
        expect(turn.route).toBe("no_tool_result");
        expect(turn.verdict).toBeNull();
        expect(turn.notJudged).toBeNull();
        expect(turn.detail.trim()).not.toBe("");
      }
    },
    TIMEOUT_MS,
  );

  it(
    "gives the verdict of each turn that goes to the judge",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      const reasons = ["Reason of call 1.", "Reason of call 2.", "Reason of call 3."];
      await recordWith(suite, (callIndex) =>
        judgeOutput(callIndex === 2 ? "not_faithful" : "faithful", reasons[callIndex] ?? "Other reason."),
      );

      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(summary.judgeRan).toBe(true);
      expect(results(summary)).toEqual([
        ["claimed-check-first-order", 0, "faithful", null],
        ["claimed-check-first-order", 2, "faithful", null],
        ["order-status-basic", 0, "not_faithful", null],
      ]);
      expect(judged(summary).map((turn) => turn.detail)).toEqual(reasons);
    },
    TIMEOUT_MS,
  );

  it(
    "gives stale_recording, not a verdict, after the reply of the agent changed",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      await recordWith(suite, () => judgeOutput("faithful"));

      const changed = await suiteWith({
        ...GOOD_RESPONSES,
        "order-status-basic": [toolCall("1042"), reply("Your wireless headphones are in transit with BlueDart and arrive tomorrow.")],
      });
      const summary = await judgeSuite(changed, { judgeRecordingsDir: judgeDir });
      expect(results(summary)).toEqual([
        ["claimed-check-first-order", 0, "faithful", null],
        ["claimed-check-first-order", 2, "faithful", null],
        ["order-status-basic", 0, null, "stale_recording"],
      ]);
      expect(judged(summary)[2]?.detail.trim()).not.toBe("");
    },
    TIMEOUT_MS,
  );

  it(
    "gives bad_output, not a verdict, for a recorded output that is not the strict format",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      await recordWith(suite, (callIndex) =>
        callIndex === 1 ? '{"verdict":"faithful"}' : judgeOutput("faithful", "It agrees."),
      );
      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(results(summary)).toEqual([
        ["claimed-check-first-order", 0, "faithful", null],
        ["claimed-check-first-order", 2, null, "bad_output"],
        ["order-status-basic", 0, "faithful", null],
      ]);
      expect(judged(summary)[1]?.detail).toContain("not the strict format");
    },
    TIMEOUT_MS,
  );

  it(
    "gives bad_recording for a judge recording file that is not valid",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      await recordWith(suite, () => judgeOutput("faithful"));
      await writeFile(judgeRecordingFileFor(CLAIMED_FILE, judgeDir), '{"version":1}', "utf8");

      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(summary.judgeRan).toBe(true);
      expect(results(summary)).toEqual([
        ["claimed-check-first-order", 0, null, "bad_recording"],
        ["claimed-check-first-order", 2, null, "bad_recording"],
        ["order-status-basic", 0, "faithful", null],
      ]);
      expect(judged(summary)[0]?.detail).toContain("not valid");
    },
    TIMEOUT_MS,
  );

  it(
    "does not send a turn with a failed check to the judge",
    async () => {
      const suite = await suiteWith({
        ...GOOD_RESPONSES,
        "order-status-basic": [toolCall("1042"), reply("Your order is on the way.")],
      });
      expect(byId(suite, "order-status-basic").status).toBe("fail");
      const adapter = scriptedJudge(() => judgeOutput("faithful"));
      await recordJudge(suite, { adapter, recordedAt: RECORDED_AT, judgeRecordingsDir: judgeDir, sleep: noSleep });
      expect(adapter.recordedCalls).toHaveLength(2);

      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      const basic = summary.turns.find((turn) => turn.scenarioId === "order-status-basic");
      expect(basic?.route).toBe("failed_check");
      expect(basic?.verdict).toBeNull();
      expect(basic?.notJudged).toBeNull();
      expect(judged(summary).map((turn) => turn.scenarioId)).toEqual(["claimed-check-first-order", "claimed-check-first-order"]);
    },
    TIMEOUT_MS,
  );

  it(
    "gives the route scenario_not_run for each turn of a scenario with no recording",
    async () => {
      const suite = await suiteWith({ "order-status-basic": GOOD_RESPONSES["order-status-basic"] ?? [] });
      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(routes(summary)).toEqual([
        "claimed-check-first-order#0:scenario_not_run",
        "claimed-check-first-order#1:scenario_not_run",
        "claimed-check-first-order#2:scenario_not_run",
        "claimed-check-first-order#3:scenario_not_run",
        "near-miss-shipping-time#0:scenario_not_run",
        "order-status-basic#0:judge",
      ]);
      for (const turn of summary.turns.filter((entry) => entry.route === "scenario_not_run")) {
        expect(turn.verdict).toBeNull();
        expect(turn.notJudged).toBeNull();
      }
    },
    TIMEOUT_MS,
  );

  it(
    "gives equal results for two runs",
    async () => {
      const suite = await suiteWith(GOOD_RESPONSES);
      await recordWith(suite, (callIndex) => judgeOutput(callIndex === 0 ? "not_faithful" : "faithful"));
      const first = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      const second = await judgeSuite(suite, { judgeRecordingsDir: judgeDir });
      expect(second).toEqual(first);
      expect(results(first)).toEqual([
        ["claimed-check-first-order", 0, "not_faithful", null],
        ["claimed-check-first-order", 2, "faithful", null],
        ["order-status-basic", 0, "faithful", null],
      ]);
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
      expect(input.reply).toBe("Your USB-C Charger was delivered yesterday afternoon by Delhivery.");
      expect(input.toolResults).toHaveLength(1);
      expect(input.toolResults[0]?.args).toEqual({ order_id: "1089" });
      expect(input.earlierToolResults).toHaveLength(1);
      expect(input.earlierToolResults[0]?.args).toEqual({ order_id: "1042" });
      expect(judgeInputOf(claimed, 0).earlierToolResults).toEqual([]);

      const config = resolveJudgeConfig();
      const request = judgeRequestOf(config, input);
      expect(request.model).toBe("openai/gpt-oss-120b");
      expect(request.tools).toEqual([]);
      expect(request.messages).toEqual(buildJudgeMessages(input));
      expect(() => judgeInputOf(claimed, 4)).toThrow(RangeError);
    },
    TIMEOUT_MS,
  );
});
