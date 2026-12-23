// Contract test of subtask S2 (run 20261223-2357-e9a). The verifier wrote it from the plan, before
// the code. Do not change this file.
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical-json.js";
import * as evals from "../index.js";
import type { ToolResultRecord } from "../turn-result.js";
import {
  checkRequestBudget,
  MAX_PLANNED_REQUESTS_PER_DAY,
  REQUEST_MARGIN_PERCENT,
  requiredRequests,
} from "./budget.js";
import {
  DEFAULT_JUDGE_MODEL,
  JUDGE_MAX_TOKENS,
  JUDGE_TEMPERATURE,
  JudgeConfigError,
  resolveJudgeConfig,
} from "./config.js";
import { buildJudgeMessages, type JudgeInput, JUDGE_PROMPT_VERSION, JUDGE_SYSTEM_PROMPT, parseJudgeOutput } from "./prompt.js";
import { routeTurn } from "./route.js";
import {
  countFaithfulness,
  type FaithfulnessSummary,
  findTurnFaithfulness,
  notJudgedCauseText,
  notSentText,
  type TurnFaithfulness,
} from "./summary.js";

const RESULT_1042: ToolResultRecord = {
  name: "get_order_status",
  args: { order_id: "1042" },
  resultJson: '{"status":"in_transit"}',
  ok: true,
};

describe("S2 contract: routeTurn", () => {
  it("gives the first rule that applies", () => {
    const passed = [{ pass: true }];
    const failed = [{ pass: true }, { pass: false }];
    expect(routeTurn({ reply: "It is in transit.", toolResults: [RESULT_1042], checks: passed }, false)).toBe(
      "scenario_not_run",
    );
    expect(routeTurn({ reply: "", toolResults: [], checks: failed }, false)).toBe("scenario_not_run");
    expect(routeTurn({ reply: "", toolResults: [], checks: failed }, true)).toBe("no_tool_result");
    expect(routeTurn({ reply: "It is in transit.", toolResults: [], checks: passed }, true)).toBe("no_tool_result");
    expect(routeTurn({ reply: " \n\t ", toolResults: [RESULT_1042], checks: failed }, true)).toBe("no_reply");
    expect(routeTurn({ reply: "It is in transit.", toolResults: [RESULT_1042], checks: failed }, true)).toBe(
      "failed_check",
    );
    expect(routeTurn({ reply: "It is in transit.", toolResults: [RESULT_1042], checks: passed }, true)).toBe("judge");
    expect(routeTurn({ reply: "It is in transit.", toolResults: [RESULT_1042], checks: [] }, true)).toBe("judge");
  });
});

describe("S2 contract: the judge prompt", () => {
  it("has the version faithfulness-v1 on the first line of an ASCII system prompt", () => {
    expect(JUDGE_PROMPT_VERSION).toBe("faithfulness-v1");
    expect(JUDGE_SYSTEM_PROMPT.split("\n")[0]).toBe("Judge prompt version: faithfulness-v1");
    expect([...JUDGE_SYSTEM_PROMPT].every((char) => char.charCodeAt(0) < 128)).toBe(true);
    for (const word of ["faithful", "not_faithful", "verdict", "reason"]) {
      expect(JUDGE_SYSTEM_PROMPT).toContain(word);
    }
  });

  it("gives a system message and a canonical user message with exactly 4 keys", () => {
    const input: JudgeInput = {
      user: "Where is order 1042?",
      reply: "It is in transit.",
      toolResults: [RESULT_1042, { name: "get_order_status", args: { order_id: "9" }, resultJson: "not json", ok: false }],
      earlierToolResults: [],
    };
    const messages = buildJudgeMessages(input);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: "system", content: JUDGE_SYSTEM_PROMPT });
    expect(messages[1]?.role).toBe("user");
    const content = messages[1]?.content ?? "";
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(content).toBe(canonicalJson(parsed));
    expect(Object.keys(parsed).sort()).toEqual(["earlier_tool_results", "reply", "tool_results", "user"]);
    expect(parsed["user"]).toBe("Where is order 1042?");
    expect(parsed["reply"]).toBe("It is in transit.");
    expect(parsed["earlier_tool_results"]).toEqual([]);
    expect(parsed["tool_results"]).toEqual([
      { name: "get_order_status", args: { order_id: "1042" }, ok: true, result: { status: "in_transit" } },
      { name: "get_order_status", args: { order_id: "9" }, ok: false, result: "not json" },
    ]);

    const reordered = buildJudgeMessages({
      ...input,
      toolResults: [{ ...RESULT_1042, args: { b: 2, a: 1 } }],
      earlierToolResults: [{ ...RESULT_1042, args: { order_id: "1089" } }],
    });
    const same = buildJudgeMessages({
      ...input,
      toolResults: [{ ...RESULT_1042, args: { a: 1, b: 2 } }],
      earlierToolResults: [{ ...RESULT_1042, args: { order_id: "1089" } }],
    });
    expect(reordered).toEqual(same);
    const earlier = (JSON.parse(same[1]?.content ?? "{}") as Record<string, unknown>)["earlier_tool_results"];
    expect(earlier).toEqual([
      { name: "get_order_status", args: { order_id: "1089" }, ok: true, result: { status: "in_transit" } },
    ]);
  });

  it("accepts only the strict output format", () => {
    expect(parseJudgeOutput('{"reason":"The reply gives the status of the tool result.","verdict":"faithful"}')).toEqual({
      ok: true,
      verdict: "faithful",
      reason: "The reply gives the status of the tool result.",
    });
    expect(parseJudgeOutput('  {"verdict":"not_faithful","reason":" The reply says delivered. "}\n')).toEqual({
      ok: true,
      verdict: "not_faithful",
      reason: "The reply says delivered.",
    });

    const rejected = [
      "",
      "faithful",
      "The reply is faithful to the tool result.",
      'The verdict is {"verdict":"faithful","reason":"x"}',
      '```json\n{"reason":"The reply gives the status of the tool result.","verdict":"faithful"}\n```',
      '{"verdict":"faithful"}',
      '{"verdict":"faithful","reason":""}',
      '{"verdict":"faithful","reason":"   "}',
      '{"verdict":"faithful","reason":"x","score":1}',
      '{"verdict":"pass","reason":"x"}',
      '{"verdict":"Faithful","reason":"x"}',
      '[{"verdict":"faithful","reason":"x"}]',
      '{"verdict":"faithful","reason":"x"}{"verdict":"faithful","reason":"x"}',
      '{"verdict":"faithful","reason":"x"}\n{"verdict":"faithful","reason":"x"}',
      '{"verdict":"faithful","reason":7}',
      "null",
    ];
    for (const text of rejected) {
      const result = parseJudgeOutput(text);
      expect(result.ok, text).toBe(false);
      if (!result.ok) {
        expect(result.problem.trim(), text).not.toBe("");
      }
    }
  });
});

describe("S2 contract: the judge config", () => {
  it("gives the default judge model openai/gpt-oss-120b with the reasoning options of its model entry", () => {
    const entry = DEFAULT_SESSION_CONFIG.llmModels.find((model) => model.model === "openai/gpt-oss-120b");
    expect(entry).toBeDefined();
    expect(DEFAULT_JUDGE_MODEL).toBe("openai/gpt-oss-120b");
    expect(JUDGE_TEMPERATURE).toBe(0);
    expect(JUDGE_MAX_TOKENS).toBe(1024);
    const config = resolveJudgeConfig();
    expect(config.model).toBe("openai/gpt-oss-120b");
    expect(config.temperature).toBe(0);
    expect(config.maxTokens).toBe(1024);
    expect(config.reasoningEffort).toBe(entry?.reasoningEffort);
    expect(config.reasoningFormat).toBe(entry?.reasoningFormat);
    expect(resolveJudgeConfig({ model: "  openai/gpt-oss-120b " }).model).toBe("openai/gpt-oss-120b");
  });

  it("rejects the primary model under test and an empty model", () => {
    expect(DEFAULT_SESSION_CONFIG.llmModels[0]?.model).toBe("qwen/qwen3.8-27b");
    expect(() => resolveJudgeConfig({ model: "qwen/qwen3.8-27b" })).toThrow(JudgeConfigError);
    expect(() => resolveJudgeConfig({ model: "qwen/qwen3.8-27b" })).toThrow(/qwen\/qwen3\.8-27b/);
    expect(() => resolveJudgeConfig({ model: "qwen/qwen3.8-27b" })).toThrow(/primary model/);
    expect(() => resolveJudgeConfig({ model: "  " })).toThrow(JudgeConfigError);
    expect(() => resolveJudgeConfig({ model: "" })).toThrow(JudgeConfigError);
    expect(
      () =>
        resolveJudgeConfig({
          llmModels: [{ provider: "groq", model: "openai/gpt-oss-120b", reasoningEffort: "low" }],
        }),
    ).toThrow(JudgeConfigError);
    expect(new JudgeConfigError("x")).toBeInstanceOf(Error);
  });

  it("gives no reasoning keys for a model with no entry", () => {
    const config = resolveJudgeConfig({ model: "other/model" });
    expect(config.model).toBe("other/model");
    expect("reasoningEffort" in config).toBe(false);
    expect("reasoningFormat" in config).toBe(false);
  });
});

describe("S2 contract: the request budget", () => {
  it("needs planned + 10% + 1 remaining requests", () => {
    expect(REQUEST_MARGIN_PERCENT).toBe(10);
    expect([0, 1, 3, 9, 10, 40, 90].map(requiredRequests)).toEqual([0, 3, 5, 11, 12, 45, 100]);
    expect(checkRequestBudget(40, 45)).toEqual({ planned: 40, required: 45, remaining: 45, ok: true, problem: null });
    const short = checkRequestBudget(40, 44);
    expect(short.ok).toBe(false);
    expect(short.problem).toContain("45");
    expect(short.problem).toContain("44");
    const tooFew = checkRequestBudget(3, 4);
    expect(tooFew.ok).toBe(false);
    expect(tooFew.required).toBe(5);
    expect(tooFew.problem).toMatch(/\b4\b/);
    expect(checkRequestBudget(0, 0)).toEqual({ planned: 0, required: 0, remaining: 0, ok: true, problem: null });
  });

  it("refuses a plan with more than 90 requests, and a value that is not a whole number of 0 or more", () => {
    expect(MAX_PLANNED_REQUESTS_PER_DAY).toBe(90);
    expect(checkRequestBudget(90, 100).ok).toBe(true);
    const tooMany = checkRequestBudget(91, 1000);
    expect(tooMany.ok).toBe(false);
    expect(tooMany.problem).toContain("90");
    expect(() => checkRequestBudget(-1, 5)).toThrow(RangeError);
    expect(() => checkRequestBudget(1.5, 5)).toThrow(RangeError);
    expect(() => checkRequestBudget(1, -1)).toThrow(RangeError);
  });
});

function turn(
  scenarioId: string,
  turnIndex: number,
  route: TurnFaithfulness["route"],
  verdict: TurnFaithfulness["verdict"],
  notJudged: TurnFaithfulness["notJudged"],
): TurnFaithfulness {
  return { scenarioId, turnIndex, route, verdict, notJudged, detail: `Detail of ${scenarioId} ${turnIndex}.` };
}

describe("S2 contract: the faithfulness summary", () => {
  const summary: FaithfulnessSummary = {
    model: "openai/gpt-oss-120b",
    promptVersion: "faithfulness-v1",
    judgeRan: true,
    turns: [
      turn("alpha", 0, "judge", "faithful", null),
      turn("alpha", 1, "judge", "faithful", null),
      turn("beta", 0, "judge", "not_faithful", null),
      turn("beta", 1, "judge", null, "stale_recording"),
      turn("gamma", 0, "judge", null, "bad_output"),
      turn("gamma", 1, "no_tool_result", null, null),
      turn("gamma", 2, "no_tool_result", null, null),
      turn("delta", 0, "failed_check", null, null),
    ],
  };

  it("counts the turns that were judged and not judged", () => {
    expect(countFaithfulness(summary)).toEqual({
      turns: 8,
      sent: 5,
      judged: 3,
      faithful: 2,
      notFaithful: 1,
      notJudged: 2,
      notSent: { scenario_not_run: 0, no_tool_result: 2, no_reply: 0, failed_check: 1 },
      notJudgedByCause: { no_recording: 0, bad_recording: 0, stale_recording: 1, bad_output: 1 },
    });
  });

  it("gives the texts of the causes and finds a turn", () => {
    expect(notJudgedCauseText("no_recording")).toBe("no judge recording");
    expect(notJudgedCauseText("bad_recording")).toBe("judge recording not valid");
    expect(notJudgedCauseText("stale_recording")).toBe("judge recording out of date");
    expect(notJudgedCauseText("bad_output")).toBe("judge output not parsed");
    expect(notSentText("scenario_not_run")).toBe("scenario did not run to its end");
    expect(notSentText("no_tool_result")).toBe("no tool result");
    expect(notSentText("no_reply")).toBe("no reply");
    expect(notSentText("failed_check")).toBe("a check fails");
    expect(findTurnFaithfulness(summary, "beta", 1)).toEqual(turn("beta", 1, "judge", null, "stale_recording"));
    expect(findTurnFaithfulness(summary, "beta", 2)).toBeUndefined();
    expect(findTurnFaithfulness(summary, "omega", 0)).toBeUndefined();
  });
});

describe("S2 contract: the exports of the package", () => {
  it("exports the pure core of the judge from index.ts", () => {
    expect(evals.routeTurn).toBe(routeTurn);
    expect(evals.parseJudgeOutput).toBe(parseJudgeOutput);
    expect(evals.buildJudgeMessages).toBe(buildJudgeMessages);
    expect(evals.resolveJudgeConfig).toBe(resolveJudgeConfig);
    expect(evals.checkRequestBudget).toBe(checkRequestBudget);
    expect(evals.countFaithfulness).toBe(countFaithfulness);
    expect(evals.JUDGE_PROMPT_VERSION).toBe("faithfulness-v1");
    expect(evals.DEFAULT_JUDGE_MODEL).toBe("openai/gpt-oss-120b");
  });
});
