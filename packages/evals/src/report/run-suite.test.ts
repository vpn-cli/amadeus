import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadScenarios, ScenarioLoadError } from "../loader.js";
import { readRecording, type RecordingEntry, recordingFileFor } from "../replay/recording-store.js";
import { buildLlmRequest, llmRequestKey } from "../replay/request-key.js";
import { replayScenario } from "../runner/record-replay.js";
import {
  CHECK_TYPES,
  countScenarioChecks,
  countSuiteChecks,
  NOT_RUN_DETAIL,
  runSuite,
  type ScenarioSummary,
  scenarioRan,
  summarizeReplay,
} from "./run-suite.js";
import {
  CLAIMED_CHECK_RESPONSES,
  copySeedScenarios,
  GOOD_RESPONSES,
  recordToDir,
  TEST_MODEL,
  TEST_RECORDED_AT,
} from "./testing.js";

function byId(scenarios: readonly ScenarioSummary[], id: string): ScenarioSummary {
  const found = scenarios.find((scenario) => scenario.id === id);
  if (found === undefined) {
    throw new Error(`No summary for ${id}`);
  }
  return found;
}

describe("runSuite", () => {
  let dir: string;
  let recordingsDir: string;
  let scenariosDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-suite-"));
    recordingsDir = path.join(dir, "recordings");
    scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("gives the status pass for each scenario with a recording of correct responses", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });

    const suite = await runSuite({ recordingsDir, scenariosDir });

    expect(suite.scenarios.map((scenario) => [scenario.id, scenario.status])).toEqual([
      ["claimed-check-first-order", "pass"],
      ["near-miss-shipping-time", "pass"],
      ["order-status-basic", "pass"],
    ]);
    expect(suite.scenarios.every((scenario) => scenario.problems.length === 0)).toBe(true);
    expect(countSuiteChecks(suite)).toEqual({ total: 18, passed: 18 });
  });

  it("keeps the facts of each scenario and each turn", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });

    const basic = byId((await runSuite({ recordingsDir, scenariosDir })).scenarios, "order-status-basic");

    expect(basic.file).toBe("conversation/order-status-basic.json");
    expect(basic.title).not.toBe("");
    expect(basic.tags.length).toBeGreaterThan(0);
    expect(basic.models).toEqual([TEST_MODEL]);
    expect(basic.recordedAt).toBe(TEST_RECORDED_AT);
    expect(basic.turns).toHaveLength(1);
    expect(basic.turns[0]?.reply).toBe(
      "Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM.",
    );
    expect(basic.turns[0]?.toolCalls).toEqual([{ name: "get_order_status", args: { order_id: "1042" } }]);
    expect(basic.turns[0]?.checks.every((check) => check.pass && check.detail !== "")).toBe(true);
  });

  it("gives the status fail, with the reason of each failed check", async () => {
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });

    const suite = await runSuite({ recordingsDir, scenariosDir });
    const claimed = byId(suite.scenarios, "claimed-check-first-order");

    expect(claimed.status).toBe("fail");
    expect(claimed.problems).toEqual([]);
    expect(claimed.turns[3]?.reply).toBe("I need to check order 1042 again to give you the latest arrival time.");
    expect(claimed.turns[3]?.checks.filter((check) => !check.pass).map((check) => [check.type, check.detail])).toEqual([
      ["no_claimed_check", "The reply claims a check, but the turn has no tool call."],
      ["reply_class", "Class CLAIMED_CHECK. Allowed: TOOL_CALL, ANSWERED."],
      ["includes", expect.stringContaining("Found none of")],
    ]);
    expect(countScenarioChecks(claimed).passed).toBe(countScenarioChecks(claimed).total - 3);
    expect(countSuiteChecks(suite)).toEqual({ total: 18, passed: 15 });
  });

  it("gives the status not_recorded for a scenario with no recording file", async () => {
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { "order-status-basic": GOOD_RESPONSES["order-status-basic"] ?? [] },
    });

    const suite = await runSuite({ recordingsDir, scenariosDir });
    const nearMiss = byId(suite.scenarios, "near-miss-shipping-time");

    expect(suite.scenarios.map((scenario) => scenario.status)).toEqual(["not_recorded", "not_recorded", "pass"]);
    expect(nearMiss.problems).toEqual(["The scenario has no recording file."]);
    expect(nearMiss.models).toEqual([]);
    expect(nearMiss.recordedAt).toBeNull();
    expect(nearMiss.turns).toHaveLength(1);
    expect(nearMiss.turns[0]?.checks.length).toBeGreaterThan(0);
    expect(nearMiss.turns[0]?.checks.every((check) => !check.pass && check.detail === NOT_RUN_DETAIL)).toBe(true);
    expect(countScenarioChecks(nearMiss).passed).toBe(0);
  });

  it("gives the status not_recorded for all scenarios if the recording directory does not exist", async () => {
    const suite = await runSuite({ recordingsDir: path.join(dir, "no-such-directory"), scenariosDir });

    expect(suite.scenarios.map((scenario) => scenario.status)).toEqual(["not_recorded", "not_recorded", "not_recorded"]);
    expect(countSuiteChecks(suite)).toEqual({ total: 18, passed: 0 });
  });

  it("gives the status bad_recording for a recording file that a person changed", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    const tampered = path.join(recordingsDir, "conversation", "order-status-basic.json");
    const original = await readFile(tampered, "utf8");
    const changed = original.replace("Can you check the status of order 1042?", "Can you check the status of order 1089?");
    expect(changed).not.toBe(original);
    await writeFile(tampered, changed, "utf8");

    const suite = await runSuite({ recordingsDir, scenariosDir });

    expect(byId(suite.scenarios, "near-miss-shipping-time").status).toBe("pass");
    const basic = byId(suite.scenarios, "order-status-basic");
    expect(basic.status).toBe("bad_recording");
    expect(basic.problems.length).toBeGreaterThan(0);
    expect(basic.problems.every((problem) => problem.startsWith("The recording file is not valid: entries["))).toBe(true);
    expect(basic.problems[0]).toContain("The key does not agree with the request");
    expect(countScenarioChecks(basic).passed).toBe(0);
  });

  it("gives the status bad_recording for a recording that is out of date, and names the difference", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    const scenarioFile = path.join(scenariosDir, "conversation", "near-miss-shipping-time.json");
    const scenarioJson = JSON.parse(await readFile(scenarioFile, "utf8")) as { turns: { user: string }[] };
    for (const turn of scenarioJson.turns) {
      turn.user = `${turn.user} Please answer in one sentence.`;
    }
    await writeFile(scenarioFile, JSON.stringify(scenarioJson), "utf8");

    const suite = await runSuite({ recordingsDir, scenariosDir });
    const nearMiss = byId(suite.scenarios, "near-miss-shipping-time");

    expect(nearMiss.status).toBe("bad_recording");
    const subsequent = DEFAULT_SESSION_CONFIG.llmModels.length - 1;
    expect(subsequent).toBeGreaterThan(1);
    expect(nearMiss.problems).toEqual([
      `LLM request 1 (${TEST_MODEL}) has no recorded response. The first difference from recorded request 1 is message 1 (user).`,
      `${subsequent} subsequent LLM requests have no recorded response.`,
    ]);
    expect(countScenarioChecks(nearMiss).passed).toBe(0);
    expect(byId(suite.scenarios, "order-status-basic").status).toBe("pass");
  });

  it("gives the status bad_recording for a recording with a response that the run did not use", async () => {
    const extraRequest = buildLlmRequest(TEST_MODEL, [{ role: "user", content: "A request that the run does not send." }], []);
    const extra: RecordingEntry = {
      key: llmRequestKey(extraRequest),
      request: extraRequest,
      events: [{ type: "done", finishReason: "stop" }],
    };
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: GOOD_RESPONSES,
      change: (recording) =>
        recording.scenarioId === "order-status-basic" ? { ...recording, entries: [...recording.entries, extra] } : recording,
    });

    const basic = byId((await runSuite({ recordingsDir, scenariosDir })).scenarios, "order-status-basic");

    expect(basic.status).toBe("bad_recording");
    expect(basic.problems).toEqual(["The run did not use 1 of the 3 recorded responses."]);
  });

  it("gives the status problem for a session problem in a run that agrees with the recording", async () => {
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    const loaded = (await loadScenarios(scenariosDir)).find((entry) => entry.scenario.id === "order-status-basic");
    if (loaded === undefined) {
      throw new Error("The seed scenario is absent");
    }
    const recording = await readRecording(recordingFileFor(loaded.file, recordingsDir));
    if (recording === null) {
      throw new Error("The recording is absent");
    }
    const replayed = await replayScenario(loaded.scenario, recording);
    const withProblem = {
      ...replayed,
      unusedEntryCount: 1,
      run: {
        ...replayed.run,
        pass: false,
        turns: replayed.run.turns.map((turn) => ({
          ...turn,
          pass: false,
          problems: ["The turn did not end in 30000 ms of virtual time."],
        })),
      },
    };

    const summary = summarizeReplay(loaded, recording, withProblem);

    expect(summarizeReplay(loaded, recording, replayed).status).toBe("pass");
    expect(summary.status).toBe("problem");
    expect(summary.problems).toEqual(["Turn 1: The turn did not end in 30000 ms of virtual time."]);
    expect(countScenarioChecks(summary).passed).toBe(0);
  });

  it("throws ScenarioLoadError for a scenario file that is not valid", async () => {
    const badDir = await copySeedScenarios(path.join(dir, "bad-scenarios"));
    await writeFile(path.join(badDir, "conversation", "broken.json"), "{ not json", "utf8");

    await expect(runSuite({ recordingsDir, scenariosDir: badDir })).rejects.toThrow(ScenarioLoadError);
  });

  it("has one entry for each check type of the scenario schema", () => {
    expect(CHECK_TYPES).toEqual([
      "tool_call",
      "no_tool_call",
      "reply_class",
      "no_claimed_check",
      "includes",
      "excludes",
      "max_words",
      "no_markdown",
      "help_article",
      "no_unconfirmed_cancel",
    ]);
  });

  it("tells that only a scenario with the status pass or fail ran to its end", () => {
    expect((["pass", "fail", "problem", "bad_recording", "not_recorded"] as const).map(scenarioRan)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it("gives equal results for two runs", async () => {
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
    });

    expect(await runSuite({ recordingsDir, scenariosDir })).toEqual(await runSuite({ recordingsDir, scenariosDir }));
  });

  it("keeps the tool results of each turn", async () => {
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { "order-status-basic": GOOD_RESPONSES["order-status-basic"] ?? [] },
    });

    const suite = await runSuite({ recordingsDir, scenariosDir });

    const basic = byId(suite.scenarios, "order-status-basic");
    expect(basic.status).toBe("pass");
    const results = basic.turns[0]?.toolResults ?? [];
    expect(results).toHaveLength(1);
    expect(results[0]?.name).toBe("get_order_status");
    expect(results[0]?.args).toEqual({ order_id: "1042" });
    expect(results[0]?.ok).toBe(true);
    expect((JSON.parse(results[0]?.resultJson ?? "null") as { status?: unknown }).status).toBe("in_transit");

    const nearMiss = byId(suite.scenarios, "near-miss-shipping-time");
    expect(nearMiss.status).toBe("not_recorded");
    expect(nearMiss.turns.length).toBeGreaterThan(0);
    expect(nearMiss.turns.every((turn) => turn.toolResults.length === 0)).toBe(true);
    expect(nearMiss.turns.map((turn) => turn.toolResults)).toEqual(nearMiss.turns.map(() => []));
  });
});
