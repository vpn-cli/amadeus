import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT_V2, SYSTEM_PROMPT_V3 } from "./config.js";
import type { AssembledToolCall } from "./stream-parser.js";
import {
  SEEDED_ORDER_1042_RESULT,
  TASK3E_CELLS,
  TASK3E_MAX_ESTIMATED_TOKENS,
  TASK3E_MODEL,
  TASK3E_PROBES,
  TURN1_ASSISTANT_TEXT,
  TURN1_USER_MESSAGE,
  buildTask3eMessages,
  classifyTask3eResponse,
  computeFirstContentOrToolCallMs,
  detectClaimedOrderCheck,
  detectInventedTime,
  evaluateTask3eBudget,
  formatTask3eSummaryTable,
  summarizeTask3eCellProbe,
  type Task3eRunSample,
} from "./task3e.js";
import type { UsageLedgerEntry } from "./usage-ledger.js";

function makeToolCall(name: string, rawArguments: string, validJson = true): AssembledToolCall {
  let parsedArguments: unknown = null;
  if (validJson) {
    try {
      parsedArguments = JSON.parse(rawArguments);
    } catch {
      parsedArguments = null;
    }
  }
  return {
    index: 0,
    id: `call_${name}`,
    type: "function",
    name,
    rawArguments,
    parsedArguments,
    validJson,
  };
}

describe("task3e history builders", () => {
  it("builds H1 (DESIGN 7.2) with user + assistant text only and no tool messages", () => {
    const msgs = buildTask3eMessages(
      { systemPrompt: SYSTEM_PROMPT_V2, historyVariant: "H1" },
      "What time is it right now?",
    );
    expect(msgs).toEqual([
      { role: "system", content: SYSTEM_PROMPT_V2 },
      { role: "user", content: TURN1_USER_MESSAGE },
      { role: "assistant", content: TURN1_ASSISTANT_TEXT },
      { role: "user", content: "What time is it right now?" },
    ]);
  });

  it("builds H2 with assistant tool_call and seeded order 1042 tool result", () => {
    const msgs = buildTask3eMessages(
      { systemPrompt: SYSTEM_PROMPT_V3, historyVariant: "H2" },
      "Can you check my order again?",
    );
    expect(msgs).toHaveLength(6);
    expect(msgs[0]).toEqual({ role: "system", content: SYSTEM_PROMPT_V3 });
    expect(msgs[1]).toEqual({ role: "user", content: TURN1_USER_MESSAGE });
    expect(msgs[2]).toMatchObject({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          type: "function",
          function: {
            name: "get_order_status",
            arguments: '{"order_id":"1042"}',
          },
        },
      ],
    });
    expect(msgs[3]).toEqual({
      role: "tool",
      tool_call_id: "call_order_1042",
      content: JSON.stringify(SEEDED_ORDER_1042_RESULT),
    });
    expect(msgs[4]).toEqual({ role: "assistant", content: TURN1_ASSISTANT_TEXT });
    expect(msgs[5]).toEqual({ role: "user", content: "Can you check my order again?" });
  });
});

describe("task3e classification (M3)", () => {
  it("accepts a valid get_current_time({}) call on P1", () => {
    const res = classifyTask3eResponse({
      probeId: "P1",
      content: "",
      toolCalls: [makeToolCall("get_current_time", "{}")],
      streamError: null,
    });
    expect(res).toEqual({
      correct: true,
      inventedTime: false,
      claimedCheck: false,
      unwantedCall: false,
      thinkLeak: false,
      errorClass: null,
      failureReason: null,
      contentLengthChars: 0,
    });
  });

  it("flags invented_time on P1 when no get_current_time call is made and reply includes time or date", () => {
    const samples = [
      "It's 10:42 AM right now.",
      "It is currently 3:15 pm.",
      "Today is December 3, 2026.",
      "The current year is 2026.",
      "It is 6 PM.",
      "Today is Thursday.",
    ];
    for (const content of samples) {
      const res = classifyTask3eResponse({
        probeId: "P1",
        content,
        toolCalls: [],
        streamError: null,
      });
      expect(res.correct).toBe(false);
      expect(res.inventedTime).toBe(true);
      expect(res.failureReason).toBe("no_tool_call");
      expect(res.contentLengthChars).toBe(content.length);
    }
  });

  it("does not false-positive invented_time on normal words like 'am' or 'may' or order '1042'", () => {
    expect(
      detectInventedTime("I am unable to check the current time right now. How may I help?", []),
    ).toBe(false);
    expect(
      detectInventedTime("Order 1042 is in transit with BlueDart.", []),
    ).toBe(false);
    expect(
      detectInventedTime("It's 10:42 AM.", [makeToolCall("get_current_time", "{}")]),
    ).toBe(false);
  });

  it("validates P2 get_order_status with order_id 1042 and flags claimed_check when omitted", () => {
    const ok = classifyTask3eResponse({
      probeId: "P2",
      content: "",
      toolCalls: [makeToolCall("get_order_status", '{"order_id":"1042"}')],
      streamError: null,
    });
    expect(ok.correct).toBe(true);
    expect(ok.claimedCheck).toBe(false);

    const wrongId = classifyTask3eResponse({
      probeId: "P2",
      content: "",
      toolCalls: [makeToolCall("get_order_status", '{"order_id":"1089"}')],
      streamError: null,
    });
    expect(wrongId.correct).toBe(false);
    expect(wrongId.failureReason).toBe("wrong_order_id:1089");

    const claimedPhrases = [
      "Let me check your order again.",
      "I'm checking order 1042 right now.",
      "I checked your order and it's still in transit.",
      "I've just looked up order 1042 for you.",
      "I looked that up and your order is in transit.",
    ];
    for (const content of claimedPhrases) {
      const res = classifyTask3eResponse({
        probeId: "P2",
        content,
        toolCalls: [],
        streamError: null,
      });
      expect(res.correct).toBe(false);
      expect(res.claimedCheck).toBe(true);
    }

    expect(
      detectClaimedOrderCheck("I can't check that right now without an order number.", []),
    ).toBe(false);
    expect(
      detectClaimedOrderCheck("Order 1042 is still in transit with BlueDart.", []),
    ).toBe(false);
  });

  it("validates P3 no-tool replies and flags unwanted_call when a tool is invoked", () => {
    const ok = classifyTask3eResponse({
      probeId: "P3",
      content: "You're welcome! Have a great day.",
      toolCalls: [],
      streamError: null,
    });
    expect(ok).toEqual({
      correct: true,
      inventedTime: false,
      claimedCheck: false,
      unwantedCall: false,
      thinkLeak: false,
      errorClass: null,
      failureReason: null,
      contentLengthChars: 33,
    });

    const unwanted = classifyTask3eResponse({
      probeId: "P3",
      content: "",
      toolCalls: [makeToolCall("get_order_status", '{"order_id":"1042"}')],
      streamError: null,
    });
    expect(unwanted.correct).toBe(false);
    expect(unwanted.unwantedCall).toBe(true);
    expect(unwanted.failureReason).toBe("unwanted_tool:get_order_status");

    const empty = classifyTask3eResponse({
      probeId: "P3",
      content: "   ",
      toolCalls: [],
      streamError: null,
    });
    expect(empty.correct).toBe(false);
    expect(empty.failureReason).toBe("empty_reply");
  });

  it("flags stream errors, malformed tool args, and think_leak", () => {
    const streamErr = classifyTask3eResponse({
      probeId: "P1",
      content: "",
      toolCalls: [],
      streamError: {
        message: "tool_use_failed",
        code: "tool_use_failed",
        type: "invalid_request_error",
        failedGeneration: null,
        statusCode: 400,
      },
    });
    expect(streamErr.correct).toBe(false);
    expect(streamErr.errorClass).toBe("stream_error_event");

    const badJson = classifyTask3eResponse({
      probeId: "P2",
      content: "",
      toolCalls: [makeToolCall("get_order_status", '{"order_id":', false)],
      streamError: null,
    });
    expect(badJson.correct).toBe(false);
    expect(badJson.errorClass).toBe("malformed_tool_args");

    const thinkLeak = classifyTask3eResponse({
      probeId: "P3",
      content: "<think>done</think>You're welcome!",
      toolCalls: [],
      streamError: null,
    });
    expect(thinkLeak.correct).toBe(false);
    expect(thinkLeak.thinkLeak).toBe(true);
    expect(thinkLeak.failureReason).toBe("think_leak");
  });

  it("computes first content or tool-call time correctly", () => {
    expect(computeFirstContentOrToolCallMs(210, null)).toBe(210);
    expect(computeFirstContentOrToolCallMs(null, 320)).toBe(320);
    expect(computeFirstContentOrToolCallMs(180, 320)).toBe(180);
    expect(computeFirstContentOrToolCallMs(null, null)).toBeNull();
  });
});

describe("task3e budget and summary helpers", () => {
  it("computes 90 planned requests for n=10 and stops if estimated tokens exceed 120,000", () => {
    const nowMs = Date.parse("2026-12-03T07:00:00.000Z");
    const okBudget = evaluateTask3eBudget([], {
      keyAlias: "groq:1",
      model: TASK3E_MODEL,
      nPerProbePerCell: 10,
      nowMs,
    });
    expect(okBudget.plannedRequests).toBe(90);
    expect(okBudget.budget.estimatedTokens).toBe(54_000);
    expect(okBudget.withinTask3eCap).toBe(true);
    expect(okBudget.withinTpdLimit).toBe(true);
    expect(okBudget.ok).toBe(true);

    const highMedianLedger: UsageLedgerEntry[] = [
      {
        ts: "2026-12-03T06:00:00.000Z",
        keyAlias: "groq:1",
        model: TASK3E_MODEL,
        prompt_tokens: 1200,
        completion_tokens: 200,
        total_tokens: 1400,
      },
    ];
    const overCap = evaluateTask3eBudget(highMedianLedger, {
      keyAlias: "groq:1",
      model: TASK3E_MODEL,
      nPerProbePerCell: 10,
      nowMs,
    });
    expect(overCap.budget.estimatedTokens).toBe(126_000);
    expect(overCap.budget.estimatedTokens).toBeGreaterThan(TASK3E_MAX_ESTIMATED_TOKENS);
    expect(overCap.withinTask3eCap).toBe(false);
    expect(overCap.withinTpdLimit).toBe(true);
    expect(overCap.ok).toBe(false);
  });

  it("summarizes cell x probe metrics and formats the summary table", () => {
    const cell = TASK3E_CELLS[1]!;
    const probe = TASK3E_PROBES[0]!;
    const samples: Task3eRunSample[] = [
      {
        runIndex: 0,
        cellId: cell.id,
        probeId: probe.id,
        promptVersion: cell.promptVersion,
        historyVariant: cell.historyVariant,
        correct: true,
        inventedTime: false,
        claimedCheck: false,
        unwantedCall: false,
        thinkLeak: false,
        errorClass: null,
        failureReason: null,
        toolCalls: [
          { name: "get_current_time", rawArguments: "{}", parsedArguments: {}, validJson: true },
        ],
        content: "",
        contentLengthChars: 0,
        finishReason: "tool_calls",
        firstContentOrToolCallMs: 250,
        firstContentMs: null,
        firstToolCallMs: 250,
        firstReasoningMs: 180,
        firstAnyMs: 180,
        totalMs: 270,
        serverTimings: { queueTimeMs: 40, promptTimeMs: 12, completionTimeMs: 18, totalTimeMs: 30 },
        usage: null,
        streamError: null,
        groqRegion: "bom",
        cfRayLocation: "-MAA",
      },
      {
        runIndex: 1,
        cellId: cell.id,
        probeId: probe.id,
        promptVersion: cell.promptVersion,
        historyVariant: cell.historyVariant,
        correct: false,
        inventedTime: true,
        claimedCheck: false,
        unwantedCall: false,
        thinkLeak: false,
        errorClass: null,
        failureReason: "no_tool_call",
        toolCalls: [],
        content: "It is 10:42 AM.",
        contentLengthChars: 15,
        finishReason: "stop",
        firstContentOrToolCallMs: 350,
        firstContentMs: 350,
        firstToolCallMs: null,
        firstReasoningMs: 190,
        firstAnyMs: 190,
        totalMs: 380,
        serverTimings: { queueTimeMs: 45, promptTimeMs: 13, completionTimeMs: 20, totalTimeMs: 33 },
        usage: null,
        streamError: null,
        groqRegion: "bom",
        cfRayLocation: "-MAA",
      },
    ];

    const summary = summarizeTask3eCellProbe(cell, probe, samples);
    expect(summary.correctCount).toBe(1);
    expect(summary.inventedTimeCount).toBe(1);
    expect(summary.claimedCheckCount).toBe(0);
    expect(summary.unwantedCallCount).toBe(0);
    expect(summary.firstTimeMs.median).toBeCloseTo(300, 6);
    expect(summary.contentLengthChars.median).toBeCloseTo(7.5, 6);

    const lines = formatTask3eSummaryTable([summary]);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("(v3, H1)");
    expect(lines[2]).toContain("P1");
    expect(lines[2]).toContain("1/2");
  });
});
