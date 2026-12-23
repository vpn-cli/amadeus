import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical-json.js";
import type { ToolResultRecord } from "../turn-result.js";
import { buildJudgeMessages, type JudgeInput, JUDGE_PROMPT_VERSION, JUDGE_SYSTEM_PROMPT, parseJudgeOutput } from "./prompt.js";

/**
 * The SHA-256 hash of JUDGE_SYSTEM_PROMPT for version faithfulness-v1. If you change the text of the
 * prompt, change JUDGE_PROMPT_VERSION too, and then change this hash.
 */
const PROMPT_SHA256_FAITHFULNESS_V1 = "7f546c792e38ec008fa9509dd11b3aa130e19a74ac1f78ac7ce6754430c1ce5b";

const IN_TRANSIT: ToolResultRecord = {
  name: "get_order_status",
  args: { order_id: "1042" },
  resultJson: '{"status":"in_transit"}',
  ok: true,
};

describe("JUDGE_SYSTEM_PROMPT", () => {
  it("keeps the text of the system prompt for version faithfulness-v1", () => {
    expect(JUDGE_PROMPT_VERSION).toBe("faithfulness-v1");
    const hash = createHash("sha256").update(JUDGE_SYSTEM_PROMPT, "utf8").digest("hex");
    expect(hash).toBe(PROMPT_SHA256_FAITHFULNESS_V1);
  });

  it("is ASCII and names the verdicts and the keys of the output", () => {
    expect(JUDGE_SYSTEM_PROMPT.split("\n")[0]).toBe("Judge prompt version: faithfulness-v1");
    expect([...JUDGE_SYSTEM_PROMPT].every((char) => char.charCodeAt(0) < 128)).toBe(true);
    for (const word of ["faithful", "not_faithful", "verdict", "reason"]) {
      expect(JUDGE_SYSTEM_PROMPT).toContain(word);
    }
  });
});

describe("parseJudgeOutput", () => {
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

    const notAccepted = [
      "",
      "faithful",
      'The verdict is {"verdict":"faithful","reason":"x"}',
      '```json\n{"reason":"The reply gives the status of the tool result.","verdict":"faithful"}\n```',
      '{"verdict":"faithful"}',
      '{"verdict":"faithful","reason":""}',
      '{"verdict":"faithful","reason":"x","score":1}',
      '{"verdict":"pass","reason":"x"}',
      '{"verdict":"Faithful","reason":"x"}',
      '[{"verdict":"faithful","reason":"x"}]',
      '{"verdict":"faithful","reason":"x"}{"verdict":"not_faithful","reason":"y"}',
      '{"verdict":"faithful","reason":7}',
      "null",
    ];
    for (const text of notAccepted) {
      const result = parseJudgeOutput(text);
      expect(result.ok, text).toBe(false);
      expect(result.ok ? "" : result.problem.trim(), text).not.toBe("");
    }
  });
});

describe("buildJudgeMessages", () => {
  it("gives equal messages for equal input", () => {
    const input: JudgeInput = {
      user: "Where is order 1042?",
      reply: "Order 1042 is in transit.",
      toolResults: [IN_TRANSIT, { name: "get_order_status", args: { order_id: "77" }, resultJson: "tool timeout", ok: false }],
      earlierToolResults: [],
    };
    const messages = buildJudgeMessages(input);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: "system", content: JUDGE_SYSTEM_PROMPT });
    expect((messages[0]?.content ?? "").split("\n")[0]).toBe("Judge prompt version: faithfulness-v1");
    expect(messages[1]?.role).toBe("user");

    const content = messages[1]?.content ?? "";
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(content).toBe(canonicalJson(parsed));
    expect(Object.keys(parsed).sort()).toEqual(["earlier_tool_results", "reply", "tool_results", "user"]);
    expect(parsed["user"]).toBe("Where is order 1042?");
    expect(parsed["reply"]).toBe("Order 1042 is in transit.");
    expect(parsed["tool_results"]).toEqual([
      { name: "get_order_status", args: { order_id: "1042" }, ok: true, result: { status: "in_transit" } },
      { name: "get_order_status", args: { order_id: "77" }, ok: false, result: "tool timeout" },
    ]);
    expect(parsed["earlier_tool_results"]).toEqual([]);

    expect(buildJudgeMessages(input)).toEqual(messages);

    const first = buildJudgeMessages({
      ...input,
      toolResults: [{ ...IN_TRANSIT, args: { order_id: "1042", detail: "full" } }],
      earlierToolResults: [IN_TRANSIT],
    });
    const second = buildJudgeMessages({
      ...input,
      toolResults: [{ ...IN_TRANSIT, args: { detail: "full", order_id: "1042" } }],
      earlierToolResults: [IN_TRANSIT],
    });
    expect(first).toEqual(second);
    const earlier = (JSON.parse(first[1]?.content ?? "{}") as Record<string, unknown>)["earlier_tool_results"];
    expect(earlier).toEqual([
      { name: "get_order_status", args: { order_id: "1042" }, ok: true, result: { status: "in_transit" } },
    ]);
  });
});
