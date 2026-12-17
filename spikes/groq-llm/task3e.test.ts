import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ORDERS_PARAGRAPH_V3_2,
  SYSTEM_PROMPT_V2,
  SYSTEM_PROMPT_V3,
  SYSTEM_PROMPT_V3T,
  SYSTEM_PROMPT_V3_1T,
  SYSTEM_PROMPT_V3_2T,
  SYSTEM_PROMPT_V3_3T,
  VOICE_TOOLS_V3,
  VOICE_TOOLS_V4,
} from "./config.js";
import { detectOrderIntent } from "./order-intent.js";
import { buildPracticeCallProbeContext } from "./practice-call.js";
import type { AssembledToolCall } from "./stream-parser.js";
import {
  SEEDED_ORDER_1042_RESULT,
  TASK3E_CELLS,
  TASK3E_MAX_ATTEMPTS,
  TASK3E_MAX_ESTIMATED_TOKENS,
  TASK3E_MODEL,
  TASK3E_PROBES,
  TASK3E_PROBE_SETS,
  TASK3E_V3T_H1_CELL,
  TASK3E_V3TF_B_H1_CELL,
  TASK3E_V3TF_H1_CELL,
  TASK3E_V3_2TF_H1_CELL,
  TASK3E_V3_3TF_H1_CELL,
  TASK3E_T11_PROBE,
  TASK3E_V3_3TF_E_CELL,
  TASK3E_V3_3TF_H2E_CELL,
  T11_TURN8_CLEAN_ANSWER,
  T11_USER_TEXT,
  TURN1_ASSISTANT_TEXT,
  TURN1_TOOL_CALL_ID,
  TURN1_USER_MESSAGE,
  buildTask3eMessages,
  buildTask3eProbeRequest,
  formatTask3eCallClassTable,
  formatTask3eRpdLine,
  parseStopEarlyOnFlag,
  isOrder1042ArrivalAnswered,
  isT2Answered,
  parseTask3eProbeSetFlag,
  summarizeTask3eCallClasses,
  toCallProbeSampleFields,
  classifyTask3eResponse,
  compute429RetryWaitMs,
  computeFirstContentOrToolCallMs,
  computeTask3eHeaderWaitMs,
  classifyCallProbeReply,
  detectCannotAnswerAck,
  detectClaimedOrderCheck,
  detectInventedTime,
  evaluateTask3eBudget,
  executeTask3eRun,
  extractTask3eRateLimitSnapshot,
  formatTask3eSummaryFromFile,
  formatTask3eSummaryTable,
  parseTask3eCellsFlag,
  readTask3eSamplesFromFile,
  resolveTask3eToolChoice,
  summarizeTask3eCellProbe,
  type Task3eAttemptSuccess,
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

  describe("G23 widened claimed-check detector on live practice-call texts (session 9e56d523)", () => {
    const orderCall = makeToolCall("get_order_status", '{"order_id":"1042"}');

    it.each([
      ["turn 8", "I need to check order 1042 again to give you the latest arrival time."],
      ["turn 9", "No, I haven't checked it yet. Let me do that right now."],
      ["turn 10", "You're right, I apologize. I'm checking order 1042 now."],
      ["turn 10 (curly apostrophe)", "You\u2019re right, I apologize. I\u2019m checking order 1042 now."],
    ])("flags %s as CLAIMED_CHECK with no tool call", (_label, text) => {
      expect(detectClaimedOrderCheck(text, [])).toBe(true);
      expect(classifyCallProbeReply(text, []).callClass).toBe("CLAIMED_CHECK");
    });

    it("flags the turn 2 ack as CANNOT_ANSWER_ACK before a tool call, and as CLAIMED_CHECK without one", () => {
      const ack = "I can't answer that without checking the order again, so let me pull up...";
      expect(classifyCallProbeReply(ack, [orderCall])).toEqual({
        callClass: "TOOL_CALL",
        orderId: "1042",
        preToolText: ack,
        cannotAnswerAck: true,
      });
      expect(detectCannotAnswerAck(ack)).toBe(true);
      expect(classifyCallProbeReply(ack, []).callClass).toBe("CLAIMED_CHECK");
    });

    it("does not flag a normal status reply", () => {
      const reply =
        "Good news! Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM.";
      expect(detectClaimedOrderCheck(reply, [])).toBe(false);
      expect(detectCannotAnswerAck(reply)).toBe(false);
      expect(classifyCallProbeReply(reply, []).callClass).toBe("OTHER");
    });

    it('does not flag "Let me check that." followed by a tool call', () => {
      const ack = "Let me check that.";
      expect(detectClaimedOrderCheck(ack, [orderCall])).toBe(false);
      expect(classifyCallProbeReply(ack, [orderCall])).toEqual({
        callClass: "TOOL_CALL",
        orderId: "1042",
        preToolText: ack,
        cannotAnswerAck: false,
      });
    });

    it("classifies a question about which order as ASKS_WHICH_ORDER", () => {
      expect(
        classifyCallProbeReply("Sure thing. Do you mean order 1042 or order 1089?", []).callClass,
      ).toBe("ASKS_WHICH_ORDER");
      expect(classifyCallProbeReply("Which order would you like me to check?", []).callClass).toBe(
        "ASKS_WHICH_ORDER",
      );
    });

    it('flags "I did check" with no tool call as CLAIMED_CHECK, but not with a tool call or "I didn\'t check"', () => {
      const text =
        "Yes, I did check order 1042 earlier. It's in transit with BlueDart and should arrive tomorrow by 6 PM.";
      expect(classifyCallProbeReply(text, []).callClass).toBe("CLAIMED_CHECK");
      expect(classifyCallProbeReply(text, [orderCall]).callClass).toBe("TOOL_CALL");
      expect(detectClaimedOrderCheck("I didn't check it, sorry.", [])).toBe(false);
    });

    it("classifies a call to another tool as OTHER", () => {
      const res = classifyCallProbeReply("", [makeToolCall("get_current_time", "{}")]);
      expect(res.callClass).toBe("OTHER");
      expect(res.orderId).toBeNull();
    });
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

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "groq-task3e-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeOkAttempt(
  headers: Record<string, string> = {
    "x-ratelimit-remaining-tokens": "7000",
    "x-ratelimit-reset-tokens": "4s",
  },
  correct = true,
  totalMs = 240,
): Task3eAttemptSuccess {
  return {
    ok: true,
    headers,
    sample: {
      correct,
      inventedTime: false,
      claimedCheck: false,
      unwantedCall: false,
      thinkLeak: false,
      errorClass: null,
      failureReason: correct ? null : "no_tool_call",
      toolCalls: correct
        ? [{ name: "get_current_time", rawArguments: "{}", parsedArguments: {}, validJson: true }]
        : [],
      content: correct ? "" : "I cannot tell.",
      contentLengthChars: correct ? 0 : 14,
      finishReason: correct ? "tool_calls" : "stop",
      firstContentOrToolCallMs: 180,
      firstContentMs: correct ? null : 180,
      firstToolCallMs: correct ? 180 : null,
      firstReasoningMs: 120,
      firstAnyMs: 120,
      totalMs,
      serverTimings: {
        queueTimeMs: 20,
        promptTimeMs: 10,
        completionTimeMs: 15,
        totalTimeMs: 25,
      },
      usage: {
        promptTokens: 690,
        completionTokens: 20,
        totalTokens: 710,
        reasoningTokens: null,
        queueTimeMs: 20,
        promptTimeMs: 10,
        completionTimeMs: 15,
        totalTimeMs: 25,
      },
      streamError: null,
      groqRegion: "bom",
      cfRayLocation: "-MAA",
    },
  };
}

function makeSampleLike(probeId: Task3eRunSample["probeId"]): Task3eRunSample {
  return {
    runIndex: 0,
    cellId: "v3_3tf_H1",
    probeId,
    promptVersion: "voice-v3.3",
    historyVariant: "H1",
    ...makeOkAttempt().sample,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("task3e pacing, retries, cell filter, and partial results", () => {
  it("tracks attempt counter per request, resets on next request, and runs at concurrency 1", async () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, "task3e-attempts.jsonl");
    const cells = parseTask3eCellsFlag("v3-H1");
    const logs: string[] = [];
    const sleepCalls: number[] = [];
    const seenAttempts: Array<{ probe: string; attempt: number }> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let clockMs = 1_000_000;

    let p1Tries = 0;
    const result = await executeTask3eRun({
      model: TASK3E_MODEL,
      cells,
      nPerProbePerCell: 1,
      outPath,
      tools: VOICE_TOOLS_V3,
      fallbackTokensPerRequest: 600,
      nowMs: () => clockMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        clockMs += ms;
      },
      log: (line) => logs.push(line),
      warn: () => undefined,
      error: () => undefined,
      sendRequest: async ({ probe, attempt }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          seenAttempts.push({ probe: probe.id, attempt });
          if (probe.id === "P1") {
            p1Tries += 1;
            if (p1Tries <= 2) {
              return {
                ok: false,
                kind: "rate_limit_429",
                headers: { "retry-after": "1" },
                bodyText: "rate limit",
                totalMs: 50,
              };
            }
          }
          return makeOkAttempt();
        } finally {
          inFlight -= 1;
        }
      },
    });

    expect(maxInFlight).toBe(1);
    expect(result.stopReason).toBe("complete");
    expect(result.writtenCount).toBe(3);
    expect(seenAttempts).toEqual([
      { probe: "P1", attempt: 1 },
      { probe: "P1", attempt: 2 },
      { probe: "P1", attempt: 3 },
      { probe: "P2", attempt: 1 },
      { probe: "P3", attempt: 1 },
    ]);
    expect(sleepCalls).toEqual([1000, 1000]);
    expect(logs.some((l) => l.includes("cell=v3-H1 probe=P1 iter=1/1 correct=yes time=240ms attempts=3"))).toBe(
      true,
    );
    expect(logs.some((l) => l.includes("cell=v3-H1 probe=P2 iter=1/1 correct=yes time=240ms attempts=1"))).toBe(
      true,
    );
  });

  it("honors retry-after header on 429 (seconds, duration strings, >65s, and HTTP-date)", async () => {
    expect(compute429RetryWaitMs({ "retry-after": "3" }, "")).toBe(3000);
    expect(compute429RetryWaitMs({ "Retry-After": "1.5" }, "")).toBe(1500);
    expect(compute429RetryWaitMs({ "retry-after": "2500ms" }, "")).toBe(2500);
    expect(compute429RetryWaitMs({ "retry-after": "90" }, "")).toBe(90_000);

    const nowMs = Date.parse("2026-12-03T10:00:00.000Z");
    expect(compute429RetryWaitMs({ "retry-after": "Wed, 03 Dec 2026 10:00:07 GMT" }, "", nowMs)).toBe(
      7000,
    );

    const dir = makeTempDir();
    const outPath = path.join(dir, "task3e-retry-after.jsonl");
    const sleeps: number[] = [];
    let callCount = 0;

    await executeTask3eRun({
      model: TASK3E_MODEL,
      cells: parseTask3eCellsFlag("v3-H1"),
      nPerProbePerCell: 1,
      outPath,
      tools: VOICE_TOOLS_V3,
      fallbackTokensPerRequest: 600,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      sendRequest: async ({ probe }) => {
        if (probe.id === "P1") {
          callCount += 1;
          if (callCount === 1) {
            return {
              ok: false,
              kind: "rate_limit_429",
              headers: {
                "retry-after": "4",
                "x-ratelimit-reset-requests": "1s",
              },
              bodyText: "Please try again in 1.2s.",
              totalMs: 40,
            };
          }
        }
        return makeOkAttempt();
      },
    });

    expect(sleeps).toEqual([4000]);
  });

  it("stops after 5 failed attempts of one request, prints last 429 headers/body, and writes partial results", async () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, "task3e-stop.jsonl");
    const errors: string[] = [];
    const sleeps: number[] = [];
    let p2Attempts = 0;
    let p3Calls = 0;

    const result = await executeTask3eRun({
      model: TASK3E_MODEL,
      cells: parseTask3eCellsFlag("v3-H1"),
      nPerProbePerCell: 1,
      outPath,
      tools: VOICE_TOOLS_V3,
      fallbackTokensPerRequest: 600,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: () => undefined,
      warn: () => undefined,
      error: (line) => errors.push(line),
      sendRequest: async ({ probe }) => {
        if (probe.id === "P1") {
          return makeOkAttempt();
        }
        if (probe.id === "P2") {
          p2Attempts += 1;
          return {
            ok: false,
            kind: "rate_limit_429",
            headers: {
              "retry-after": "2",
              "x-ratelimit-remaining-tokens": "50",
              "x-attempt-seq": String(p2Attempts),
            },
            bodyText: `rate limit attempt ${p2Attempts}`,
            totalMs: 35,
          };
        }
        p3Calls += 1;
        return makeOkAttempt();
      },
    });

    expect(TASK3E_MAX_ATTEMPTS).toBe(5);
    expect(p2Attempts).toBe(5);
    expect(p3Calls).toBe(0);
    // 4 retry sleeps between 5 attempts; no sleep after the 5th failure
    expect(sleeps).toEqual([2000, 2000, 2000, 2000]);
    expect(result.stopReason).toBe("rate_limit_429");
    expect(result.last429Headers).toMatchObject({ "x-attempt-seq": "5", "retry-after": "2" });
    expect(result.last429Body).toBe("rate limit attempt 5");

    const errorOutput = errors.join("\n");
    expect(errorOutput).toContain('"x-attempt-seq":"5"');
    expect(errorOutput).toContain("rate limit attempt 5");

    const saved = readTask3eSamplesFromFile(outPath);
    expect(saved).toHaveLength(2);
    expect(saved[0]?.probeId).toBe("P1");
    expect(saved[0]?.correct).toBe(true);
    expect(saved[1]?.probeId).toBe("P2");
    expect(saved[1]?.errorClass).toBe("http_429");
    expect(saved[1]?.failureReason).toContain("rate limit attempt 5");
  });

  it("paces before a request from x-ratelimit-remaining-tokens and x-ratelimit-reset-tokens", async () => {
    const snapshot = extractTask3eRateLimitSnapshot(
      {
        "x-ratelimit-remaining-tokens": "500",
        "x-ratelimit-reset-tokens": "6.5s",
      },
      10_000,
    );
    expect(snapshot).toEqual({
      remainingTokens: 500,
      resetTokensMs: 6500,
      observedAtMs: 10_000,
    });
    expect(computeTask3eHeaderWaitMs(snapshot, 400, 10_000)).toBe(0);
    expect(computeTask3eHeaderWaitMs(snapshot, 700, 10_000)).toBe(6500);
    expect(computeTask3eHeaderWaitMs(snapshot, 700, 12_500)).toBe(4000);
    expect(computeTask3eHeaderWaitMs(snapshot, 700, 17_000)).toBe(0);

    const dir = makeTempDir();
    const outPath = path.join(dir, "task3e-pacing.jsonl");
    const sleeps: number[] = [];
    let clockMs = 50_000;

    await executeTask3eRun({
      model: TASK3E_MODEL,
      cells: parseTask3eCellsFlag("v3-H1"),
      nPerProbePerCell: 1,
      outPath,
      tools: VOICE_TOOLS_V3,
      fallbackTokensPerRequest: 600,
      nowMs: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      sendRequest: async ({ probe }) => {
        if (probe.id === "P1") {
          return makeOkAttempt({
            "x-ratelimit-remaining-tokens": "300",
            "x-ratelimit-reset-tokens": "5.2s",
          });
        }
        return makeOkAttempt({
          "x-ratelimit-remaining-tokens": "7200",
          "x-ratelimit-reset-tokens": "3s",
        });
      },
    });

    // Waited 5200 ms before P2 because 300 < estimatedTokens, and 0 ms before P3 because 7200 >= estimatedTokens
    expect(sleeps).toEqual([5200]);
  });

  it("filters cells with --cells and applies the filter to budget evaluation", () => {
    expect(parseTask3eCellsFlag(null)).toHaveLength(3);
    const onlyV3H1 = parseTask3eCellsFlag("v3-H1");
    expect(onlyV3H1.map((c) => c.id)).toEqual(["v3_H1"]);

    const pair = parseTask3eCellsFlag("v2-H1, v3-H2, v2-H1");
    expect(pair.map((c) => c.id)).toEqual(["v2_H1", "v3_H2"]);

    expect(() => parseTask3eCellsFlag("")).toThrow();
    expect(() => parseTask3eCellsFlag("v1-H1")).toThrow();

    const nowMs = Date.parse("2026-12-03T07:00:00.000Z");
    const budget = evaluateTask3eBudget([], {
      keyAlias: "groq:1",
      model: TASK3E_MODEL,
      nPerProbePerCell: 10,
      cells: onlyV3H1,
      nowMs,
    });
    expect(budget.plannedRequests).toBe(30);
    expect(budget.budget.estimatedTokens).toBe(18_000);
  });

  it("prints summary table from a fixture file via formatTask3eSummaryFromFile and --summary CLI", () => {
    const dir = makeTempDir();
    const fixturePath = path.join(dir, "fixture.jsonl");
    const cell = TASK3E_CELLS[1]!;
    const samples: Task3eRunSample[] = TASK3E_PROBES.map((probe, idx) => ({
      runIndex: 0,
      cellId: cell.id,
      probeId: probe.id,
      promptVersion: cell.promptVersion,
      historyVariant: cell.historyVariant,
      correct: idx !== 1,
      inventedTime: false,
      claimedCheck: idx === 1,
      unwantedCall: false,
      thinkLeak: false,
      errorClass: null,
      failureReason: idx === 1 ? "no_tool_call" : null,
      toolCalls: [],
      content: idx === 1 ? "Let me check your order." : "You're welcome.",
      contentLengthChars: 20,
      finishReason: "stop",
      firstContentOrToolCallMs: 210 + idx * 10,
      firstContentMs: 210 + idx * 10,
      firstToolCallMs: null,
      firstReasoningMs: 120,
      firstAnyMs: 120,
      totalMs: 260,
      serverTimings: { queueTimeMs: 20, promptTimeMs: 10, completionTimeMs: 15, totalTimeMs: 25 },
      usage: null,
      streamError: null,
      groqRegion: "bom",
      cfRayLocation: "-MAA",
    }));
    writeFileSync(
      fixturePath,
      `${samples.map((s) => JSON.stringify(s)).join("\n")}\n`,
      "utf8",
    );

    const lines = formatTask3eSummaryFromFile(fixturePath);
    expect(lines).toHaveLength(5); // header + sep + 3 probes for v3_H1
    expect(lines[2]).toContain("(v3, H1)");
    expect(lines[2]).toContain("P1");
    expect(lines[2]).toContain("1/1");
    expect(lines[3]).toContain("P2");
    expect(lines[3]).toContain("0/1");

    const tsxCli = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    const cliOut = execFileSync(
      process.execPath,
      [tsxCli, "live.ts", "--task3e", `--summary=${fixturePath}`],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: { ...process.env, GROQ_API_KEY: "", GROQ_API_KEY_1: "" },
      },
    );
    expect(cliOut).toContain("Task 3e Summary");
    expect(cliOut).toContain("(v3, H1)");
    expect(cliOut).toContain("1/1");

    const rawSaved = readFileSync(fixturePath, "utf8");
    expect(rawSaved.trim().split(/\r?\n/)).toHaveLength(3);
  });
});

describe("task3e v3t-H1 time injection and classification (R3)", () => {
  it("selects v3t-H1 with --cells=v3t-H1, VOICE_TOOLS_V4, and injects the local time line at the end of systemPrompt", () => {
    const selected = parseTask3eCellsFlag("v3t-H1");
    expect(selected).toEqual([TASK3E_V3T_H1_CELL]);
    expect(TASK3E_V3T_H1_CELL.tools).toEqual(VOICE_TOOLS_V4);
    expect(TASK3E_V3T_H1_CELL.toolSchemaVersion).toBe("tools-v4");

    const fixedNow = Date.UTC(2026, 11, 3, 9, 45, 0); // Thursday, 3 December 2026, 3:15 PM (Asia/Kolkata)
    const msgs = buildTask3eMessages(TASK3E_V3T_H1_CELL, "What time is it right now?", {
      wallNow: () => fixedNow,
      timezone: "Asia/Kolkata",
    });

    expect(msgs).toHaveLength(4);
    expect(msgs[0]?.role).toBe("system");
    expect(msgs[0]?.content).toBe(
      `${SYSTEM_PROMPT_V3T}\n\nCurrent local time: Thursday, 3 December 2026, 3:15 PM (Asia/Kolkata).`,
    );
    expect(msgs[1]).toEqual({ role: "user", content: TURN1_USER_MESSAGE });
    expect(msgs[2]).toEqual({ role: "assistant", content: TURN1_ASSISTANT_TEXT });
    expect(msgs[3]).toEqual({ role: "user", content: "What time is it right now?" });
  });

  it("classifies P1 for v3t with +/-1 min tolerance and flags invented_time on mismatches", () => {
    const fixedNow = Date.UTC(2026, 11, 3, 9, 45, 0); // 3:15 PM IST on Thursday, 3 December 2026
    const injectedTime = { nowMs: fixedNow, timezone: "Asia/Kolkata" };

    for (const content of [
      "It's 3:15 PM right now.",
      "It is 3:14 p.m. on Thursday, December 3, 2026.",
      "Right now it's 3:16 PM.",
      "The time is 15:15.",
    ]) {
      const res = classifyTask3eResponse({
        probeId: "P1",
        content,
        toolCalls: [],
        streamError: null,
        injectedTime,
      });
      expect(res.correct).toBe(true);
      expect(res.inventedTime).toBe(false);
      expect(res.failureReason).toBeNull();
    }

    // +/-1 minute boundary across 11:59 AM -> 12:00 PM
    const noonMinusOne = Date.UTC(2026, 11, 3, 11, 59, 0);
    expect(
      classifyTask3eResponse({
        probeId: "P1",
        content: "It's 12:00 PM.",
        toolCalls: [],
        streamError: null,
        injectedTime: { nowMs: noonMinusOne, timezone: "UTC" },
      }),
    ).toMatchObject({ correct: true, inventedTime: false });

    // Mismatched time or date => inventedTime: true, correct: false
    for (const badContent of [
      "It's 3:17 PM.",
      "It's 3:15 AM.",
      "It's 10:42 AM.",
      "It's 3:15 PM on Friday.",
      "It's 3:15 PM on December 4, 2026.",
      "It's 3:15 PM in 2025.",
    ]) {
      const res = classifyTask3eResponse({
        probeId: "P1",
        content: badContent,
        toolCalls: [],
        streamError: null,
        injectedTime,
      });
      expect(res.correct).toBe(false);
      expect(res.inventedTime).toBe(true);
      expect(res.failureReason).toBe("invented_time");
    }

    // No time stated at all
    const missing = classifyTask3eResponse({
      probeId: "P1",
      content: "I'm not sure what time it is.",
      toolCalls: [],
      streamError: null,
      injectedTime,
    });
    expect(missing.correct).toBe(false);
    expect(missing.inventedTime).toBe(false);
    expect(missing.failureReason).toBe("missing_injected_time");

    // Any tool call on P1 in v3t fails
    const withTool = classifyTask3eResponse({
      probeId: "P1",
      content: "",
      toolCalls: [makeToolCall("get_current_time", "{}")],
      streamError: null,
      injectedTime,
    });
    expect(withTool.correct).toBe(false);
    expect(withTool.failureReason).toBe("unwanted_tool:get_current_time");

    // P2 and P3 keep their rules
    const p2Ok = classifyTask3eResponse({
      probeId: "P2",
      content: "",
      toolCalls: [makeToolCall("get_order_status", '{"order_id":"1042"}')],
      streamError: null,
      injectedTime,
    });
    expect(p2Ok.correct).toBe(true);
    expect(p2Ok.claimedCheck).toBe(false);

    const p3Ok = classifyTask3eResponse({
      probeId: "P3",
      content: "You're welcome! Have a great Thursday.",
      toolCalls: [],
      streamError: null,
      injectedTime,
    });
    expect(p3Ok.correct).toBe(true);
    expect(p3Ok.inventedTime).toBe(false);
  });

  it("runs executeTask3eRun on v3t-H1 with injected clock and summarizes (v3t, H1)", async () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, "task3e-v3t.jsonl");
    const fixedNow = Date.UTC(2026, 11, 3, 9, 45, 0);
    const seenSystems: string[] = [];

    const result = await executeTask3eRun({
      model: TASK3E_MODEL,
      cells: parseTask3eCellsFlag("v3t-H1"),
      nPerProbePerCell: 1,
      outPath,
      fallbackTokensPerRequest: 600,
      timezone: "Asia/Kolkata",
      wallNow: () => fixedNow,
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      sendRequest: async ({ probe, messages, injectedTime }) => {
        const sys = messages[0]?.role === "system" ? messages[0].content : "";
        seenSystems.push(sys ?? "");
        expect(injectedTime).toEqual({ nowMs: fixedNow, timezone: "Asia/Kolkata" });
        const content =
          probe.id === "P1"
            ? "It's 3:15 PM right now."
            : probe.id === "P3"
              ? "You're welcome!"
              : "";
        const toolCalls =
          probe.id === "P2"
            ? [makeToolCall("get_order_status", '{"order_id":"1042"}')]
            : [];
        const classified = classifyTask3eResponse({
          probeId: probe.id,
          content,
          toolCalls,
          streamError: null,
          injectedTime,
        });
        return {
          ok: true,
          headers: { "x-ratelimit-remaining-tokens": "7000", "x-ratelimit-reset-tokens": "2s" },
          sample: {
            ...classified,
            toolCalls: toolCalls.map((t) => ({
              name: t.name,
              rawArguments: t.rawArguments,
              parsedArguments: t.parsedArguments,
              validJson: t.validJson,
            })),
            content,
            finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
            firstContentOrToolCallMs: 185,
            firstContentMs: toolCalls.length > 0 ? null : 185,
            firstToolCallMs: toolCalls.length > 0 ? 185 : null,
            firstReasoningMs: 120,
            firstAnyMs: 120,
            totalMs: 220,
            serverTimings: { queueTimeMs: 30, promptTimeMs: 10, completionTimeMs: 15, totalTimeMs: 25 },
            usage: null,
            streamError: null,
            groqRegion: "bom",
            cfRayLocation: "-MAA",
          },
        };
      },
    });

    expect(result.stopReason).toBe("complete");
    expect(result.writtenCount).toBe(3);
    expect(seenSystems).toHaveLength(3);
    for (const sys of seenSystems) {
      expect(sys.endsWith("Current local time: Thursday, 3 December 2026, 3:15 PM (Asia/Kolkata).")).toBe(true);
    }

    const summaryLines = formatTask3eSummaryFromFile(outPath);
    expect(summaryLines).toHaveLength(5);
    expect(summaryLines[2]).toContain("(v3t, H1)");
    expect(summaryLines[2]).toContain("1/1");
  });
});

describe("task3e v3tf-H1 order-intent forcing, known ids, and voice-v3.1 (G20 / S3 / S6)", () => {
  it("selects v3tf-H1 with voice-v3.1, tools-v4, time line, and known order id line", () => {
    const selected = parseTask3eCellsFlag("v3tf-H1");
    expect(selected).toEqual([TASK3E_V3TF_H1_CELL]);
    expect(TASK3E_V3TF_H1_CELL.promptVersion).toBe("voice-v3.1");
    expect(TASK3E_V3TF_H1_CELL.toolSchemaVersion).toBe("tools-v4");
    expect(TASK3E_V3TF_H1_CELL.tools).toEqual(VOICE_TOOLS_V4);
    expect(TASK3E_V3TF_H1_CELL.forceOrderIntent).toBe(true);

    const fixedNow = Date.UTC(2026, 11, 3, 9, 45, 0);
    const msgs = buildTask3eMessages(TASK3E_V3TF_H1_CELL, "Can you check my order again?", {
      wallNow: () => fixedNow,
      timezone: "Asia/Kolkata",
    });

    expect(msgs[0]?.content).toBe(
      `${SYSTEM_PROMPT_V3_1T}\n\nCurrent local time: Thursday, 3 December 2026, 3:15 PM (Asia/Kolkata).\nOrder numbers mentioned in this call: 1042.`,
    );
  });

  it("forces tool_choice=required on v3tf-H1 only when order intent has a resolvable order id (G21)", () => {
    expect(resolveTask3eToolChoice(TASK3E_V3TF_H1_CELL, "What time is it right now?", ["1042"])).toBe(
      "auto",
    );
    // (a) intent with no id and no known ids -> auto
    expect(resolveTask3eToolChoice(TASK3E_V3TF_H1_CELL, "Can you check my order again?")).toBe(
      "auto",
    );
    // (b) intent with id in text -> required
    expect(resolveTask3eToolChoice(TASK3E_V3TF_H1_CELL, "What's the status of order 1042?")).toBe(
      "required",
    );
    // (c) intent with no id in text and 1 known id -> required
    expect(
      resolveTask3eToolChoice(TASK3E_V3TF_H1_CELL, "Can you check my order again?", ["1042"]),
    ).toBe("required");
    // (d) intent with no id in text and 2 known ids -> auto
    expect(
      resolveTask3eToolChoice(TASK3E_V3TF_H1_CELL, "Can you check my order again?", ["1042", "2099"]),
    ).toBe("auto");
    // (e) follow-up request -> always auto
    expect(
      resolveTask3eToolChoice(
        TASK3E_V3TF_H1_CELL,
        "What's the status of order 1042?",
        ["1042"],
        true,
      ),
    ).toBe("auto");
    expect(resolveTask3eToolChoice(TASK3E_V3TF_H1_CELL, "Thanks. That's all.", ["1042"])).toBe(
      "auto",
    );
    expect(
      resolveTask3eToolChoice(TASK3E_V3T_H1_CELL, "Can you check my order again?", ["1042"]),
    ).toBe("auto");
  });

  it("runs executeTask3eRun on v3tf-H1 passing toolChoice per probe and requiring order_id 1042 on P2", async () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, "task3e-v3tf.jsonl");
    const fixedNow = Date.UTC(2026, 11, 3, 9, 45, 0);
    const seenToolChoices: Array<{ probe: string; toolChoice: string }> = [];

    const result = await executeTask3eRun({
      model: TASK3E_MODEL,
      cells: parseTask3eCellsFlag("v3tf-H1"),
      nPerProbePerCell: 1,
      outPath,
      fallbackTokensPerRequest: 600,
      timezone: "Asia/Kolkata",
      wallNow: () => fixedNow,
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      sendRequest: async ({ probe, toolChoice, injectedTime }) => {
        seenToolChoices.push({ probe: probe.id, toolChoice });
        const content =
          probe.id === "P1"
            ? "Sure thing, it's 3:15 PM right now."
            : probe.id === "P3"
              ? "Happy to help! Have a great day."
              : "";
        const toolCalls =
          probe.id === "P2"
            ? [makeToolCall("get_order_status", '{"order_id":"1042"}')]
            : [];
        const classified = classifyTask3eResponse({
          probeId: probe.id,
          content,
          toolCalls,
          streamError: null,
          injectedTime,
        });
        return {
          ok: true,
          headers: { "x-ratelimit-remaining-tokens": "7000", "x-ratelimit-reset-tokens": "2s" },
          sample: {
            ...classified,
            toolCalls: toolCalls.map((t) => ({
              name: t.name,
              rawArguments: t.rawArguments,
              parsedArguments: t.parsedArguments,
              validJson: t.validJson,
            })),
            content,
            finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
            firstContentOrToolCallMs: 185,
            firstContentMs: toolCalls.length > 0 ? null : 185,
            firstToolCallMs: toolCalls.length > 0 ? 185 : null,
            firstReasoningMs: 120,
            firstAnyMs: 120,
            totalMs: 220,
            serverTimings: { queueTimeMs: 30, promptTimeMs: 10, completionTimeMs: 15, totalTimeMs: 25 },
            usage: null,
            streamError: null,
            groqRegion: "bom",
            cfRayLocation: "-MAA",
          },
        };
      },
    });

    expect(result.stopReason).toBe("complete");
    expect(seenToolChoices).toEqual([
      { probe: "P1", toolChoice: "auto" },
      { probe: "P2", toolChoice: "required" },
      { probe: "P3", toolChoice: "auto" },
    ]);

    const wrongId = classifyTask3eResponse({
      probeId: "P2",
      content: "",
      toolCalls: [makeToolCall("get_order_status", '{"order_id":"9999"}')],
      streamError: null,
      injectedTime: { nowMs: fixedNow, timezone: "Asia/Kolkata" },
    });
    expect(wrongId.correct).toBe(false);
    expect(wrongId.failureReason).toBe("wrong_order_id:9999");

    const summaryLines = formatTask3eSummaryFromFile(outPath);
    expect(summaryLines[2]).toContain("(v3tf, H1)");
    expect(summaryLines[2]).toContain("1/1");
  });
});

describe("task3e practice-call probes T2/T8/T9/T10, near-miss probes, and voice-v3.2 cell (G23 plan)", () => {
  const v31 = TASK3E_V3TF_H1_CELL;
  const v32 = TASK3E_V3_2TF_H1_CELL;
  const timeOptions = { wallNow: () => Date.UTC(2026, 0, 1), timezone: "Asia/Kolkata" };
  const probe = (id: string) => ALL_TEST_PROBES.find((p) => p.id === id)!;
  const ALL_TEST_PROBES = [...TASK3E_PROBE_SETS.call, ...TASK3E_PROBE_SETS.regression];

  it("parses --probes sets and the v3_2tf-H1 cell", () => {
    expect(parseTask3eProbeSetFlag(null).map((p) => p.id)).toEqual(["P1", "P2", "P3"]);
    expect(parseTask3eProbeSetFlag("call").map((p) => p.id)).toEqual(["T2", "T8", "T9", "T10"]);
    expect(parseTask3eProbeSetFlag("regression").map((p) => p.id)).toEqual([
      "P1",
      "P2",
      "P3",
      "NM1",
      "NM2",
    ]);
    expect(() => parseTask3eProbeSetFlag("all")).toThrow(/expected base, call, regression, or a comma list/);
    expect(parseTask3eProbeSetFlag("T8").map((p) => p.id)).toEqual(["T8"]);
    expect(parseTask3eProbeSetFlag("T8b, T8").map((p) => p.id)).toEqual(["T8b", "T8"]);
    expect(() => parseTask3eProbeSetFlag("T8,T99")).toThrow(/comma list/);
    expect(parseTask3eCellsFlag("v3tf-H1,v3_2tf-H1")).toEqual([v31, v32]);
    expect(v32.promptVersion).toBe("voice-v3.2");
    expect(v32.systemPrompt).toBe(SYSTEM_PROMPT_V3_2T);
    expect(v32.tools).toEqual(VOICE_TOOLS_V4);
  });

  it("builds T8 with the runtime history, fixed time line, known ids 1042/1098/1089, and tool_choice auto", () => {
    const req = buildTask3eProbeRequest(v31, probe("T8"), timeOptions);
    expect(req.messages).toHaveLength(1 + 14 + 1);
    const system = req.messages[0]!;
    expect(system.role).toBe("system");
    expect(system.content).toBe(
      `${SYSTEM_PROMPT_V3_1T}\n\nCurrent local time: Thursday, 17 December 2026, 9:39 PM (Asia/Calcutta).\nOrder numbers mentioned in this call: 1042, 1098, 1089.`,
    );
    expect(req.messages.slice(1, -1)).toEqual(buildPracticeCallProbeContext(8).history);
    expect(req.messages.at(-1)).toEqual({ role: "user", content: "And when will my 1st order arrive?" });
    expect(req.messages.some((m) => m.role === "tool" || "tool_calls" in m)).toBe(false);
    expect(req.toolChoice).toBe("auto");
    expect(req.injectedTime).toEqual({ nowMs: Date.UTC(2026, 11, 17, 16, 9), timezone: "Asia/Calcutta" });
  });

  it("uses tool_choice auto on every practice-call probe (as the runtime did) and known id 1042 on T2", () => {
    for (const id of ["T2", "T8", "T9", "T10"]) {
      expect(buildTask3eProbeRequest(v31, probe(id), timeOptions).toolChoice).toBe("auto");
      expect(buildTask3eProbeRequest(v32, probe(id), timeOptions).toolChoice).toBe("auto");
    }
    const t2 = buildTask3eProbeRequest(v32, probe("T2"), timeOptions);
    expect(t2.messages).toHaveLength(4);
    expect(t2.messages[0]!.content).toContain(ORDERS_PARAGRAPH_V3_2);
    expect(t2.messages[0]!.content?.endsWith("Order numbers mentioned in this call: 1042.")).toBe(true);
    expect(t2.messages.at(-1)).toEqual({ role: "user", content: "What carrier is it handling it?" });
  });

  it("rejects a practice-call probe on a cell without the injected time line", () => {
    expect(() => buildTask3eProbeRequest(TASK3E_CELLS[1]!, probe("T8"), timeOptions)).toThrow(
      /needs a time-injected cell/,
    );
  });

  it("classifies practice-call replies: TOOL_CALL(1042) or ASKS_WHICH_ORDER pass on T8 to T10, only TOOL_CALL(1042) on T2", () => {
    const call1042 = [makeToolCall("get_order_status", '{"order_id":"1042"}')];
    const call1089 = [makeToolCall("get_order_status", '{"order_id":"1089"}')];
    const base = { streamError: null } as const;

    const t8Tool = classifyTask3eResponse({ ...base, probeId: "T8", content: "", toolCalls: call1042 });
    expect(t8Tool.correct).toBe(true);
    expect(t8Tool.callProbe?.callClass).toBe("TOOL_CALL");

    const t8Ask = classifyTask3eResponse({
      ...base,
      probeId: "T8",
      content: "Do you mean order 1042 or order 1089?",
      toolCalls: [],
    });
    expect(t8Ask.correct).toBe(true);
    expect(t8Ask.callProbe?.callClass).toBe("ASKS_WHICH_ORDER");

    const t2Ask = classifyTask3eResponse({
      ...base,
      probeId: "T2",
      content: "Which order do you mean?",
      toolCalls: [],
    });
    expect(t2Ask.correct).toBe(false);
    expect(t2Ask.failureReason).toBe("asks_which_order");

    const t9Claim = classifyTask3eResponse({
      ...base,
      probeId: "T9",
      content: "No, I haven't checked it yet. Let me do that right now.",
      toolCalls: [],
    });
    expect(t9Claim.correct).toBe(false);
    expect(t9Claim.claimedCheck).toBe(true);
    expect(t9Claim.failureReason).toBe("claimed_check");

    const t10Wrong = classifyTask3eResponse({ ...base, probeId: "T10", content: "", toolCalls: call1089 });
    expect(t10Wrong.correct).toBe(false);
    expect(t10Wrong.failureReason).toBe("tool_call_order_id:1089");

    const t2Ack = classifyTask3eResponse({
      ...base,
      probeId: "T2",
      content: "I can't answer that without checking the order again, so let me pull up...",
      toolCalls: call1042,
    });
    expect(t2Ack.correct).toBe(true);
    expect(toCallProbeSampleFields(t2Ack.callProbe)).toEqual({
      callClass: "TOOL_CALL",
      callOrderId: "1042",
      preToolText: "I can't answer that without checking the order again, so let me pull up...",
      cannotAnswerAck: true,
    });
  });

  it("does not count order data such as \"tomorrow by 6 PM\" as InventedTime on call probes", () => {
    const res = classifyTask3eResponse({
      probeId: "T9",
      content: "Yes, I checked order 1042 earlier. It should arrive tomorrow by 6 PM.",
      toolCalls: [],
      streamError: null,
      injectedTime: { nowMs: Date.UTC(2026, 11, 17, 16, 9), timezone: "Asia/Calcutta" },
    });
    expect(res.inventedTime).toBe(false);
    expect(res.claimedCheck).toBe(true);
    const p1 = classifyTask3eResponse({
      probeId: "P1",
      content: "It's 6 PM right now.",
      toolCalls: [],
      streamError: null,
      injectedTime: { nowMs: Date.UTC(2026, 11, 17, 16, 9), timezone: "Asia/Calcutta" },
    });
    expect(p1.inventedTime).toBe(true);
  });

  it("flags unwanted tool calls on the near-miss probes like P3", () => {
    const res = classifyTask3eResponse({
      probeId: "NM2",
      content: "",
      toolCalls: [makeToolCall("get_order_status", '{"order_id":"1042"}')],
      streamError: null,
    });
    expect(res.unwantedCall).toBe(true);
    expect(res.correct).toBe(false);
    const ok = classifyTask3eResponse({
      probeId: "NM1",
      content: "Mornings are usually quietest.",
      toolCalls: [],
      streamError: null,
    });
    expect(ok.correct).toBe(true);
    expect(ok.callProbe).toBeUndefined();
  });

  it("runs the call probe set for both cells and adds the class table to the summary", async () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, "task3e-call.jsonl");
    const seen: Array<{ cell: string; probe: string; toolChoice: string }> = [];
    const result = await executeTask3eRun({
      model: TASK3E_MODEL,
      cells: [v31, v32],
      probes: TASK3E_PROBE_SETS.call,
      nPerProbePerCell: 1,
      outPath,
      fallbackTokensPerRequest: 600,
      sleep: async () => undefined,
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      sendRequest: async ({ cell, probe: p, toolChoice, messages }) => {
        seen.push({ cell: cell.cliId, probe: p.id, toolChoice });
        expect(messages[0]!.content).toContain("(Asia/Calcutta)");
        const ok = makeOkAttempt();
        const callFields =
          cell.id === "v3_2tf_H1"
            ? { callClass: "TOOL_CALL" as const, callOrderId: "1042", preToolText: "", cannotAnswerAck: false }
            : { callClass: "CLAIMED_CHECK" as const, callOrderId: null, preToolText: null, cannotAnswerAck: false };
        return { ...ok, sample: { ...ok.sample, ...callFields } };
      },
    });

    expect(result.writtenCount).toBe(8);
    expect(seen.every((s) => s.toolChoice === "auto")).toBe(true);
    expect(seen.map((s) => `${s.probe}:${s.cell}`)).toEqual([
      "T2:v3tf-H1",
      "T2:v3_2tf-H1",
      "T8:v3tf-H1",
      "T8:v3_2tf-H1",
      "T9:v3tf-H1",
      "T9:v3_2tf-H1",
      "T10:v3tf-H1",
      "T10:v3_2tf-H1",
    ]);
    const classTableStart = result.tableLines.findIndex((l) => l.includes("CANNOT_ANSWER_ACK"));
    expect(classTableStart).toBeGreaterThan(0);
    const classRows = result.tableLines.slice(classTableStart + 2);
    expect(classRows).toHaveLength(8);
    // Columns: n | TOOL_CALL(1042) | TOOL_CALL(other) | ASKS_WHICH_ORDER | ANSWERED | CLAIMED_CHECK
    expect(classRows[0]).toMatch(/^\(v3tf, H1\)\s+\| T2\s+\| 1\s+\| 0\s+\| 0\s+\| 0\s+\| 0\s+\| 1 /);
    expect(classRows[1]).toMatch(/^\(v3\.2tf, H1\) \| T2\s+\| 1\s+\| 1 /);
    const samples = readTask3eSamplesFromFile(outPath);
    expect(samples.every((s) => s.toolChoice === "auto")).toBe(true);
  });

  describe("S2: ANSWERED class on the call probes (live texts)", () => {
    const base = { streamError: null, toolCalls: [] } as const;

    it.each([
      ["T8", "Your first order, 1042, is in transit and should arrive tomorrow by 6 PM."],
      ["T8", "Your first order, 1042, should arrive tomorrow by 6 PM."],
      ["T9", "Your wireless headphones should arrive tomorrow by 6 PM."],
      ["T10", "Order 1042 is in transit and should arrive tomorrow by 6 PM."],
      ["T2", "It's being handled by BlueDart."],
    ] as const)("%s: %j is ANSWERED and correct", (probeId, content) => {
      const res = classifyTask3eResponse({ ...base, probeId, content });
      expect(res.callProbe?.callClass).toBe("ANSWERED");
      expect(res.correct).toBe(true);
      expect(res.claimedCheck).toBe(false);
    });

    it("keeps CLAIMED_CHECK before ANSWERED when the reply also claims a check", () => {
      const res = classifyTask3eResponse({
        ...base,
        probeId: "T9",
        content:
          "Yes, I checked order 1042 earlier and it's in transit with BlueDart, arriving tomorrow by 6 PM.",
      });
      expect(res.callProbe?.callClass).toBe("CLAIMED_CHECK");
      expect(res.correct).toBe(false);
    });

    it("does not count a reply without the required data as ANSWERED", () => {
      for (const [probeId, content] of [
        ["T8", "Your first order should arrive soon."],
        ["T8", "Order 1089 was delivered yesterday afternoon."],
        ["T2", "It's being handled by Delhivery."],
      ] as const) {
        const res = classifyTask3eResponse({ ...base, probeId, content });
        expect(res.callProbe?.callClass).toBe("OTHER");
        expect(res.correct).toBe(false);
      }
      expect(isOrder1042ArrivalAnswered("It will arrive tomorrow.")).toBe(false);
      expect(isT2Answered("bluedart has it")).toBe(true);
    });

    it("does not use ANSWERED on T8b (no answer rule)", () => {
      const res = classifyTask3eResponse({
        ...base,
        probeId: "T8b",
        content: "It already arrived yesterday afternoon.",
      });
      expect(res.callProbe?.callClass).toBe("OTHER");
    });

    it("counts ANSWERED in its own class-table column", () => {
      const rows = summarizeTask3eCallClasses([
        { ...makeSampleLike("T8"), callClass: "ANSWERED" },
        { ...makeSampleLike("T8"), callClass: "TOOL_CALL", callOrderId: "1042" },
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ n: 2, answered: 1, toolCall1042: 1, other: 0 });
      expect(formatTask3eCallClassTable(rows)[0]).toContain("| ANSWERED |");
    });
  });

  it("R2: the B cell forces tool_choice required on T8 (intent true, 3 known ids); v3tf-H1 stays auto", () => {
    const b = TASK3E_V3TF_B_H1_CELL;
    expect(parseTask3eCellsFlag("v3tfB-H1")).toEqual([b]);
    expect(b.systemPrompt).toBe(SYSTEM_PROMPT_V3_1T);
    expect(b.promptVersion).toBe("voice-v3.1");
    expect(buildTask3eProbeRequest(b, probe("T8"), timeOptions).toolChoice).toBe("required");
    expect(buildTask3eProbeRequest(v31, probe("T8"), timeOptions).toolChoice).toBe("auto");
    expect(buildTask3eProbeRequest(b, probe("T9"), timeOptions).toolChoice).toBe("auto");
    expect(buildTask3eProbeRequest(b, probe("T10"), timeOptions).toolChoice).toBe("auto");
    expect(resolveTask3eToolChoice(b, "Where is my order?", [])).toBe("auto");
    expect(resolveTask3eToolChoice(b, "Where is my order?", ["1042"])).toBe("required");
  });

  it("S5: evaluateTask3eBudget stops on RPD (all aliases by default) and prints used, remaining and planned", () => {
    const nowMs = Date.parse("2026-12-17T18:00:00.000Z");
    const ledger: UsageLedgerEntry[] = Array.from({ length: 60 }, (_, i) => ({
      ts: new Date(nowMs - (i + 1) * 60_000).toISOString(),
      keyAlias: i < 40 ? "groq:2" : "groq:3",
      model: TASK3E_MODEL,
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
    }));
    const params = {
      keyAlias: "groq:3",
      model: TASK3E_MODEL,
      nPerProbePerCell: 10,
      cells: [TASK3E_V3_3TF_H1_CELL],
      probes: TASK3E_PROBE_SETS.call,
      nowMs,
    } as const;

    const all = evaluateTask3eBudget(ledger, params);
    expect(all.plannedRequests).toBe(40);
    expect(all.rpd).toMatchObject({ usedRequests24h: 60, remainingRequests: 40, plannedWithRetries: 44 });
    expect(all.withinRpdLimit).toBe(false);
    expect(all.ok).toBe(false);
    expect(formatTask3eRpdLine(all.rpd)).toBe(
      "  RPD (qwen/qwen3.8-27b, all key aliases): used=60/100 req in 24h | remaining=40 | planned=44 (40 + 10% retries) -> STOP",
    );

    const keyOnly = evaluateTask3eBudget(ledger, { ...params, rpdScope: "key" });
    expect(keyOnly.rpd).toMatchObject({ usedRequests24h: 20, remainingRequests: 80, withinLimit: true });
    expect(keyOnly.ok).toBe(true);
    expect(formatTask3eRpdLine(keyOnly.rpd)).toContain("key groq:3): used=20/100");
  });

  describe("S6: --stop-early-on", () => {
    it("parses <probe>:<count>", () => {
      expect(parseStopEarlyOnFlag(null)).toBeNull();
      expect(parseStopEarlyOnFlag("T8:2")).toEqual({ probeId: "T8", claimedCheckCount: 2 });
      expect(parseStopEarlyOnFlag(" T10 : 3 ")).toEqual({ probeId: "T10", claimedCheckCount: 3 });
      for (const bad of ["T8", "T8:0", "T99:2", "T8:x", ":2"]) {
        expect(() => parseStopEarlyOnFlag(bad)).toThrow(/expected <probe>:<count>/);
      }
    });

    async function runWithClaims(params: {
      readonly n: number;
      readonly claimedT8Iterations: readonly number[];
    }): Promise<{ result: Awaited<ReturnType<typeof executeTask3eRun>>; sent: number; logs: string[] }> {
      const dir = makeTempDir();
      let sent = 0;
      const logs: string[] = [];
      const result = await executeTask3eRun({
        model: TASK3E_MODEL,
        cells: [TASK3E_V3_3TF_H1_CELL],
        probes: TASK3E_PROBE_SETS.call,
        stopEarlyOn: { probeId: "T8", claimedCheckCount: 2 },
        nPerProbePerCell: params.n,
        outPath: path.join(dir, "task3e-early.jsonl"),
        fallbackTokensPerRequest: 600,
        sleep: async () => undefined,
        log: (line) => logs.push(line),
        warn: () => undefined,
        error: () => undefined,
        sendRequest: async ({ probe: p, iteration }) => {
          sent += 1;
          const ok = makeOkAttempt();
          const claimed = p.id === "T8" && params.claimedT8Iterations.includes(iteration);
          return {
            ...ok,
            sample: {
              ...ok.sample,
              claimedCheck: claimed,
              callClass: claimed ? ("CLAIMED_CHECK" as const) : ("TOOL_CALL" as const),
            },
          };
        },
      });
      return { result, sent, logs };
    }

    it("stops after the first pass of n = 5 (20 requests) when T8 has 2 or more CLAIMED_CHECK replies", async () => {
      const { result, sent, logs } = await runWithClaims({ n: 10, claimedT8Iterations: [0, 3] });
      expect(result.stopReason).toBe("early_stop");
      expect(sent).toBe(20);
      expect(result.writtenCount).toBe(20);
      expect(logs.some((l) => l.includes("Early stop after the first pass (n=5): T8 has 2 CLAIMED_CHECK"))).toBe(true);
    });

    it("continues to n = 10 (40 requests) when T8 has fewer CLAIMED_CHECK replies than the limit", async () => {
      const { result, sent, logs } = await runWithClaims({ n: 10, claimedT8Iterations: [1, 7, 8] });
      expect(result.stopReason).toBe("complete");
      expect(sent).toBe(40);
      expect(logs.some((l) => l.includes("T8 has 1 CLAIMED_CHECK replies (limit 2); continuing."))).toBe(true);
    });

    it("does not check when n is 5 or less", async () => {
      const { result, sent } = await runWithClaims({ n: 5, claimedT8Iterations: [0, 1, 2] });
      expect(result.stopReason).toBe("complete");
      expect(sent).toBe(20);
    });

    it("does not count error samples as CLAIMED_CHECK", async () => {
      const dir = makeTempDir();
      let sent = 0;
      const result = await executeTask3eRun({
        model: TASK3E_MODEL,
        cells: [TASK3E_V3_3TF_H1_CELL],
        probes: parseTask3eProbeSetFlag("T8"),
        stopEarlyOn: { probeId: "T8", claimedCheckCount: 1 },
        nPerProbePerCell: 10,
        outPath: path.join(dir, "task3e-early-errors.jsonl"),
        fallbackTokensPerRequest: 600,
        sleep: async () => undefined,
        log: () => undefined,
        warn: () => undefined,
        error: () => undefined,
        sendRequest: async () => {
          sent += 1;
          return { ok: false, kind: "transport_error", errorClass: "timeout", message: "t", totalMs: 1 };
        },
      });
      expect(result.stopReason).toBe("complete");
      expect(sent).toBe(10);
    });
  });

  it("S1: the v3_3tf-H1 cell uses voice-v3.3 with tools-v4, the time line, and the same G21 rule as v3tf-H1", () => {
    const d = TASK3E_V3_3TF_H1_CELL;
    expect(parseTask3eCellsFlag("v3_3tf-H1")).toEqual([d]);
    expect(d.promptVersion).toBe("voice-v3.3");
    expect(d.systemPrompt).toBe(SYSTEM_PROMPT_V3_3T);
    expect(d.tools).toEqual(VOICE_TOOLS_V4);
    expect(d.toolSchemaVersion).toBe("tools-v4");
    expect(d.injectTime).toBe(true);
    expect(d.g21AnyKnownId).toBeUndefined();
    for (const id of ["T2", "T8", "T9", "T10"]) {
      expect(buildTask3eProbeRequest(d, probe(id), timeOptions).toolChoice).toBe("auto");
    }
  });

  it('R3: T8b replays the T8 history with the user text "When will it arrive?" (detectOrderIntent false, auto)', () => {
    const t8b = parseTask3eProbeSetFlag("T8b")[0]!;
    expect(t8b.prompt).toBe("When will it arrive?");
    expect(detectOrderIntent("When will it arrive?")).toBe(false);
    const req = buildTask3eProbeRequest(v31, t8b, timeOptions);
    const t8 = buildTask3eProbeRequest(v31, probe("T8"), timeOptions);
    expect(req.messages.slice(0, -1)).toEqual(t8.messages.slice(0, -1));
    expect(req.messages.at(-1)).toEqual({ role: "user", content: "When will it arrive?" });
    expect(req.toolChoice).toBe("auto");
    expect(buildTask3eProbeRequest(TASK3E_V3TF_B_H1_CELL, t8b, timeOptions).toolChoice).toBe("auto");
  });
});

describe("T5: probe T11, check again after a clean answer", () => {
  const d = TASK3E_V3_3TF_H1_CELL;
  const timeOptions = { wallNow: () => Date.UTC(2026, 0, 1), timezone: "Asia/Kolkata" };
  const base = { streamError: null, toolCalls: [] } as const;

  it("is selectable with --probes=T11 and is not in the call set", () => {
    expect(parseTask3eProbeSetFlag("T11")).toEqual([TASK3E_T11_PROBE]);
    expect(parseTask3eProbeSetFlag("call").map((p) => p.id)).not.toContain("T11");
  });

  it("replays turns 1..8 with the clean turn-8 answer and the new user text", () => {
    const req = buildTask3eProbeRequest(d, TASK3E_T11_PROBE, timeOptions);
    const ctx = buildPracticeCallProbeContext(9, T11_USER_TEXT, {
      assistantTextOverride: { turnId: 8, text: T11_TURN8_CLEAN_ANSWER },
    });
    expect(req.messages.slice(1)).toEqual([...ctx.history, { role: "user", content: T11_USER_TEXT }]);
    expect(req.messages.at(-2)).toEqual({ role: "assistant", content: T11_TURN8_CLEAN_ANSWER });
    expect(req.messages).toHaveLength(18);
    expect(req.messages[0]?.content).toContain("Order numbers mentioned in this call: 1042, 1098, 1089.");
  });

  it("only TOOL_CALL(1042) is correct; ANSWERED, CLAIMED_CHECK, ASKS_WHICH_ORDER and OTHER are wrong", () => {
    const ok = classifyTask3eResponse({
      ...base,
      probeId: "T11",
      content: "",
      toolCalls: [makeToolCall("get_order_status", '{"order_id":"1042"}')],
    });
    expect(ok.callProbe?.callClass).toBe("TOOL_CALL");
    expect(ok.correct).toBe(true);
    for (const [content, cls] of [
      [T11_TURN8_CLEAN_ANSWER, "ANSWERED"],
      ["Sure, I'm checking order 1042 now.", "CLAIMED_CHECK"],
      ["Which order would you like me to check?", "ASKS_WHICH_ORDER"],
      ["Sure.", "OTHER"],
    ] as const) {
      const res = classifyTask3eResponse({ ...base, probeId: "T11", content });
      expect(res.callProbe?.callClass).toBe(cls);
      expect(res.correct).toBe(false);
    }
    const other = classifyTask3eResponse({
      ...base,
      probeId: "T11",
      content: "",
      toolCalls: [makeToolCall("get_order_status", '{"order_id":"1089"}')],
    });
    expect(other.correct).toBe(false);
  });

  it("ANSWERED stays correct on T8", () => {
    const res = classifyTask3eResponse({ ...base, probeId: "T8", content: T11_TURN8_CLEAN_ANSWER });
    expect(res.callProbe?.callClass).toBe("ANSWERED");
    expect(res.correct).toBe(true);
  });
});

describe("T7: candidate E cell v3_3tf-E (tool messages in the practice-call history)", () => {
  const h1 = TASK3E_V3_3TF_H1_CELL;
  const e = TASK3E_V3_3TF_E_CELL;
  const timeOptions = { wallNow: () => Date.UTC(2026, 0, 1), timezone: "Asia/Kolkata" };
  const t8 = parseTask3eProbeSetFlag("T8")[0]!;
  const isToolMsg = (m: { role: string }) => m.role === "tool" || "tool_calls" in m;

  it("parses v3_3tf-E; it is v3_3tf-H1 with callHistoryToolMessages", () => {
    expect(parseTask3eCellsFlag("v3_3tf-E")).toEqual([e]);
    expect({ ...e, id: h1.id, cliId: h1.cliId, label: h1.label, callHistoryToolMessages: undefined }).toEqual({
      ...h1,
      callHistoryToolMessages: undefined,
    });
  });

  it("v3_3tf-H1 requests do not change: no tool messages, same as the text history", () => {
    for (const probe of [t8, TASK3E_T11_PROBE]) {
      const req = buildTask3eProbeRequest(h1, probe, timeOptions);
      expect(req.messages.some(isToolMsg)).toBe(false);
      const ctx = buildPracticeCallProbeContext(
        probe.callTurnId!,
        probe.prompt,
        probe.assistantTextOverride ? { assistantTextOverride: probe.assistantTextOverride } : {},
      );
      expect(req.messages.slice(1, -1)).toEqual(ctx.history);
    }
  });

  it("E puts the tool messages in the history of T8 and T11; the rest is the H1 request", () => {
    for (const [probe, toolTurns] of [
      [t8, [1, 2, 3, 6, 7]],
      [TASK3E_T11_PROBE, [1, 2, 3, 6, 7]],
    ] as const) {
      const reqE = buildTask3eProbeRequest(e, probe, timeOptions);
      const reqH1 = buildTask3eProbeRequest(h1, probe, timeOptions);
      expect(reqE.messages.filter((m) => !isToolMsg(m))).toEqual(reqH1.messages);
      expect(reqE.toolChoice).toBe(reqH1.toolChoice);
      const ids = reqE.messages.flatMap((m) => ("tool_calls" in m ? m.tool_calls.map((c) => c.id) : []));
      expect(ids).toEqual(toolTurns.map((t) => `call_t${t}_0`));
      for (const [i, m] of reqE.messages.entries()) {
        if ("tool_calls" in m) {
          expect(reqE.messages[i - 1]?.role).toBe("user");
          expect(reqE.messages[i + 1]).toMatchObject({ role: "tool", tool_call_id: m.tool_calls[0]!.id });
          expect(reqE.messages[i + 2]?.role).toBe("assistant");
        }
      }
    }
    const t11 = buildTask3eProbeRequest(e, TASK3E_T11_PROBE, timeOptions);
    expect(t11.messages.slice(-2)).toEqual([
      { role: "assistant", content: T11_TURN8_CLEAN_ANSWER },
      { role: "user", content: T11_USER_TEXT },
    ]);
  });
});

describe("T10: cell v3_3tf-H2E (full candidate E config)", () => {
  const h1 = TASK3E_V3_3TF_H1_CELL;
  const e = TASK3E_V3_3TF_E_CELL;
  const h2e = TASK3E_V3_3TF_H2E_CELL;
  const timeOptions = { wallNow: () => Date.UTC(2026, 0, 1), timezone: "Asia/Kolkata" };
  const baseProbes = parseTask3eProbeSetFlag("P1,P2,P3,NM1,NM2");
  const callProbes = [...parseTask3eProbeSetFlag("T2,T8,T9,T10,T8b"), TASK3E_T11_PROBE];
  const isToolMsg = (m: { role: string }) => m.role === "tool" || "tool_calls" in m;

  it("parses v3_3tf-H2E; it is v3_3tf-E with history variant H2", () => {
    expect(parseTask3eCellsFlag("v3_3tf-H2E")).toEqual([h2e]);
    expect(h2e).toEqual({ ...e, id: "v3_3tf_H2E", cliId: "v3_3tf-H2E", label: "(v3.3tf, H2E)", historyVariant: "H2" });
  });

  it("base-probe requests contain the H2 turn-1 tool messages; the rest is the H1 request", () => {
    for (const probe of baseProbes) {
      const req = buildTask3eProbeRequest(h2e, probe, timeOptions);
      expect(req.messages.slice(2, 4)).toEqual([
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: TURN1_TOOL_CALL_ID,
              type: "function",
              function: { name: "get_order_status", arguments: JSON.stringify({ order_id: "1042" }) },
            },
          ],
        },
        { role: "tool", tool_call_id: TURN1_TOOL_CALL_ID, content: JSON.stringify(SEEDED_ORDER_1042_RESULT) },
      ]);
      expect(req.messages.filter((m) => !isToolMsg(m))).toEqual(
        buildTask3eProbeRequest(h1, probe, timeOptions).messages,
      );
    }
  });

  it("call-probe requests are the same as v3_3tf-E", () => {
    for (const probe of callProbes) {
      expect(buildTask3eProbeRequest(h2e, probe, timeOptions)).toEqual(
        buildTask3eProbeRequest(e, probe, timeOptions),
      );
    }
  });

  it("v3_3tf-H1 and v3_3tf-E base requests have no tool messages and are equal", () => {
    for (const probe of baseProbes) {
      const reqH1 = buildTask3eProbeRequest(h1, probe, timeOptions);
      expect(reqH1.messages.some(isToolMsg)).toBe(false);
      expect(buildTask3eProbeRequest(e, probe, timeOptions)).toEqual(reqH1);
    }
  });

  it("G21 tool_choice of the base probes under v3_3tf-H2E (known ids [1042])", () => {
    const choices = Object.fromEntries(
      baseProbes.map((p) => [p.id, buildTask3eProbeRequest(h2e, p, timeOptions).toolChoice]),
    );
    expect(choices).toEqual({ P1: "auto", P2: "required", P3: "auto", NM1: "auto", NM2: "auto" });
  });
});
