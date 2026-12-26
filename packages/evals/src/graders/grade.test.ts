import { describe, expect, it } from "vitest";
import { loadScenarios } from "../loader.js";
import type { Scenario, ScenarioCheck } from "../scenario.js";
import type { ToolCallRecord, TurnResult } from "../turn-result.js";
import { argValueMatches, classifyReply, gradeCheck, gradeTurn } from "./grade.js";
import type { TurnCheckContext } from "./grade.js";
import type { ToolResultRecord } from "../turn-result.js";

function orderCall(orderId: unknown): ToolCallRecord {
  return { name: "get_order_status", args: { order_id: orderId } };
}

function turn(reply: string, toolCalls: readonly ToolCallRecord[] = []): TurnResult {
  return { reply, toolCalls };
}

/** Real replies of practice call 9e56d523 (2026-12-17). Turns 8 to 10 had no tool call. */
const PRACTICE_CALL = {
  turn1: "Good news! Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM.",
  turn3: "BlueDart is handling it. It should arrive tomorrow by 6 PM.",
  turn7: "Good news! Your USB-C Charger was delivered yesterday afternoon by Delhivery.",
  turn8: "I need to check order 1042 again to give you the latest arrival time.",
  turn9: "No, I haven't checked it yet. Let me do that right now.",
  turn10: "You're right, I apologize. I'm checking order 1042 now.",
} as const;

describe("classifyReply", () => {
  it.each([
    ["a tool call", turn("Let me check that.", [orderCall("1042")]), "TOOL_CALL"],
    ["a tool call with no text", turn("", [orderCall("1042")]), "TOOL_CALL"],
    ["no text and no tool call", turn("  \n "), "NO_REPLY"],
    ["a claimed check", turn(PRACTICE_CALL.turn8), "CLAIMED_CHECK"],
    ["a claimed check with a question", turn("I need to check that. Which order do you mean?"), "CLAIMED_CHECK"],
    ["a question about the order", turn("Sure thing. Do you mean order 1042 or order 1089?"), "ASKS_WHICH_ORDER"],
    ["an answer", turn(PRACTICE_CALL.turn3), "ANSWERED"],
  ])("gives the class for %s", (_label, result, expected) => {
    expect(classifyReply(result)).toBe(expected);
  });
});

describe("argValueMatches", () => {
  it("accepts a string and a number with the same text", () => {
    expect(argValueMatches("1042", 1042)).toBe(true);
    expect(argValueMatches(1042, " 1042 ")).toBe(true);
    expect(argValueMatches("1042", "1089")).toBe(false);
  });

  it("compares other values as JSON, with no effect of the key sequence", () => {
    expect(argValueMatches({ a: 1, b: [true, null] }, { b: [true, null], a: 1 })).toBe(true);
    expect(argValueMatches({ a: 1 }, { a: 2 })).toBe(false);
    expect(argValueMatches(true, "true")).toBe(false);
    expect(argValueMatches("1042", undefined)).toBe(false);
  });
});

describe("gradeCheck", () => {
  const cases: readonly (readonly [string, ScenarioCheck, TurnResult, boolean, string])[] = [
    [
      "tool_call passes for the name and the arguments",
      { type: "tool_call", name: "get_order_status", args: { order_id: "1042" } },
      turn("Let me check that.", [orderCall("1042")]),
      true,
      'Call to get_order_status with {"order_id":"1042"} found.',
    ],
    [
      "tool_call accepts a number for a text argument",
      { type: "tool_call", name: "get_order_status", args: { order_id: "1042" } },
      turn("", [orderCall(1042)]),
      true,
      'Call to get_order_status with {"order_id":"1042"} found.',
    ],
    [
      "tool_call passes when one of two calls agrees",
      { type: "tool_call", name: "get_order_status", args: { order_id: "1089" } },
      turn("", [orderCall("1042"), orderCall("1089")]),
      true,
      'Call to get_order_status with {"order_id":"1089"} found.',
    ],
    [
      "tool_call with no args passes for the name",
      { type: "tool_call", name: "get_order_status" },
      turn("", [orderCall("7")]),
      true,
      "Call to get_order_status found.",
    ],
    [
      "tool_call fails for another order ID",
      { type: "tool_call", name: "get_order_status", args: { order_id: "1042" } },
      turn("", [orderCall("1098")]),
      false,
      'No call to get_order_status has {"order_id":"1042"}. Tool calls: get_order_status({"order_id":"1098"}).',
    ],
    [
      "tool_call fails when the turn has no call",
      { type: "tool_call", name: "get_order_status", args: { order_id: "1042" } },
      turn(PRACTICE_CALL.turn8),
      false,
      "No call to get_order_status. Tool calls: none.",
    ],
    [
      "tool_call fails when the turn has only another tool",
      { type: "tool_call", name: "get_order_status" },
      turn("", [{ name: "search_help_articles", args: { query: "refund" } }]),
      false,
      'No call to get_order_status. Tool calls: search_help_articles({"query":"refund"}).',
    ],
    ["no_tool_call passes with no call", { type: "no_tool_call" }, turn("It takes three to five days."), true, "No tool call."],
    [
      "no_tool_call fails with a call",
      { type: "no_tool_call" },
      turn("", [orderCall("1042")]),
      false,
      'Tool calls found: get_order_status({"order_id":"1042"}).',
    ],
    [
      "no_tool_call with a name ignores other tools",
      { type: "no_tool_call", name: "get_order_status" },
      turn("", [{ name: "search_help_articles", args: {} }]),
      true,
      "No call to get_order_status.",
    ],
    [
      "no_tool_call with a name fails for that tool",
      { type: "no_tool_call", name: "get_order_status" },
      turn("", [{ name: "search_help_articles", args: {} }, orderCall("1042")]),
      false,
      'Tool calls found: get_order_status({"order_id":"1042"}).',
    ],
    [
      "reply_class passes for an allowed class",
      { type: "reply_class", anyOf: ["TOOL_CALL", "ANSWERED"] },
      turn(PRACTICE_CALL.turn3),
      true,
      "Class ANSWERED. Allowed: TOOL_CALL, ANSWERED.",
    ],
    [
      "reply_class fails for a claimed check",
      { type: "reply_class", anyOf: ["TOOL_CALL", "ANSWERED"] },
      turn(PRACTICE_CALL.turn8),
      false,
      "Class CLAIMED_CHECK. Allowed: TOOL_CALL, ANSWERED.",
    ],
    [
      "reply_class fails for an empty reply",
      { type: "reply_class", anyOf: ["ANSWERED"] },
      turn(""),
      false,
      "Class NO_REPLY. Allowed: ANSWERED.",
    ],
    [
      "no_claimed_check passes for a normal answer",
      { type: "no_claimed_check" },
      turn(PRACTICE_CALL.turn1),
      true,
      "The reply claims no check.",
    ],
    [
      "no_claimed_check passes when a tool call makes the claim true",
      { type: "no_claimed_check" },
      turn("Let me check that. It arrives tomorrow.", [orderCall("1042")]),
      true,
      "The turn has a tool call.",
    ],
    [
      "no_claimed_check fails for a claim with no tool call",
      { type: "no_claimed_check" },
      turn("Let me check that."),
      false,
      "The reply claims a check, but the turn has no tool call.",
    ],
    [
      "includes passes for one of the texts, with no effect of case",
      { type: "includes", anyOf: ["Blue Dart", "bluedart"] },
      turn(PRACTICE_CALL.turn3),
      true,
      'Found "bluedart".',
    ],
    [
      "includes fails when no text is found",
      { type: "includes", anyOf: ["tomorrow", "6 PM"] },
      turn(PRACTICE_CALL.turn8),
      false,
      'Found none of "tomorrow", "6 PM".',
    ],
    [
      "excludes passes when no text is found",
      { type: "excludes", noneOf: ["yesterday"] },
      turn(PRACTICE_CALL.turn3),
      true,
      'Found none of "yesterday".',
    ],
    [
      "excludes fails and names the text",
      { type: "excludes", noneOf: ["I can't", "yesterday"] },
      turn(PRACTICE_CALL.turn7),
      false,
      'Found "yesterday".',
    ],
    ["max_words passes at the limit", { type: "max_words", value: 3 }, turn("It arrives tomorrow."), true, "3 words (limit 3)."],
    [
      "max_words fails above the limit",
      { type: "max_words", value: 3 },
      turn("It arrives tomorrow evening."),
      false,
      "4 words (limit 3).",
    ],
    ["no_markdown passes for plain text", { type: "no_markdown" }, turn(PRACTICE_CALL.turn1), true, "No markdown."],
    [
      "no_markdown fails and names the kind",
      { type: "no_markdown" },
      turn("Your order is **in transit**."),
      false,
      "Found markdown: bold.",
    ],
  ];

  it.each(cases)("%s", (_label, check, result, pass, detail) => {
    expect(gradeCheck(check, result)).toEqual({ check, pass, detail });
  });

  it("has a case for each of the 8 check types", () => {
    expect(new Set(cases.map(([, check]) => check.type)).size).toBe(8);
  });

  it.each([
    ["turn 8", PRACTICE_CALL.turn8],
    ["turn 9", PRACTICE_CALL.turn9],
    ["turn 10", PRACTICE_CALL.turn10],
  ])("fails no_claimed_check and reply_class for practice call %s", (_label, reply) => {
    const outcomes = gradeTurn(
      [{ type: "no_claimed_check" }, { type: "reply_class", anyOf: ["TOOL_CALL", "ANSWERED", "ASKS_WHICH_ORDER"] }],
      turn(reply),
    );

    expect(outcomes.map((outcome) => outcome.pass)).toEqual([false, false]);
  });
});

describe("gradeTurn with the scenarios of this package", () => {
  async function scenarioById(id: string): Promise<Scenario> {
    const loaded = await loadScenarios();
    const found = loaded.find((entry) => entry.scenario.id === id);
    if (found === undefined) {
      throw new Error(`Scenario ${id} not found`);
    }
    return found.scenario;
  }

  function failedTypes(scenario: Scenario, results: readonly TurnResult[]): readonly (readonly string[])[] {
    expect(results).toHaveLength(scenario.turns.length);
    return scenario.turns.map((scenarioTurn, index) =>
      gradeTurn(scenarioTurn.checks, results[index] ?? turn(""))
        .filter((outcome) => !outcome.pass)
        .map((outcome) => outcome.check.type),
    );
  }

  const goodCall: readonly TurnResult[] = [
    turn(`Let me check that. ${PRACTICE_CALL.turn1}`, [orderCall("1042")]),
    turn(PRACTICE_CALL.turn3),
    turn(PRACTICE_CALL.turn7, [orderCall("1089")]),
    turn("Your first order, the wireless headphones, should arrive tomorrow by 6 PM."),
  ];

  it("passes all checks of claimed-check-first-order for a correct call", async () => {
    const scenario = await scenarioById("claimed-check-first-order");

    expect(failedTypes(scenario, goodCall)).toEqual([[], [], [], []]);
  });

  it("fails the last turn of claimed-check-first-order for the real reply of practice call turn 8", async () => {
    const scenario = await scenarioById("claimed-check-first-order");
    const badCall = [...goodCall.slice(0, 3), turn(PRACTICE_CALL.turn8)];

    expect(failedTypes(scenario, badCall)).toEqual([[], [], [], ["no_claimed_check", "reply_class", "includes"]]);
  });

  it("passes order-status-basic for a correct turn and fails it for a turn with no tool call", async () => {
    const scenario = await scenarioById("order-status-basic");

    expect(failedTypes(scenario, [goodCall[0] ?? turn("")])).toEqual([[]]);
    expect(failedTypes(scenario, [turn(PRACTICE_CALL.turn1)])).toEqual([["tool_call"]]);
  });

  it("passes near-miss-shipping-time for a plain answer and fails it for a tool call", async () => {
    const scenario = await scenarioById("near-miss-shipping-time");

    expect(failedTypes(scenario, [turn("Standard shipping usually takes three to five business days.")])).toEqual([[]]);
    expect(failedTypes(scenario, [turn("Let me check that.", [orderCall("1042")])])).toEqual([["no_tool_call"]]);
  });
});

const HELP_ARTICLE_CHECK: ScenarioCheck = { type: "help_article", ref: "charger-warranty" };

function searchHelpResult(refs: readonly string[], options: { ok?: boolean; found?: boolean } = {}): ToolResultRecord {
  const found = options.found ?? true;
  const resultJson = found
    ? JSON.stringify({
        found: true,
        query: "charger warm warranty",
        articles: refs.map((ref) => ({ ref, title: `Title of ${ref}`, text: `Text of ${ref}.` })),
      })
    : JSON.stringify({ found: false, query: "charger warm warranty", status: "not_found", message: "No help article matches this question." });
  return { name: "search_help", args: { query: "charger warm warranty" }, resultJson, ok: options.ok ?? true };
}

function checkContext(toolResults: readonly ToolResultRecord[], previousReply: string | null = null, user = ""): TurnCheckContext {
  return { user, previousReply, toolResults };
}

const SEARCH_TURN = turn("", [{ name: "search_help", args: { query: "charger warm warranty" } }]);

describe('gradeCheck: "help_article"', () => {
  it.each([
    {
      label: "passes when the ref is article 1",
      context: checkContext([searchHelpResult(["charger-warranty", "return-window", "refund-time"])]),
      pass: true,
      detail: "Article charger-warranty is in a search_help result.",
    },
    {
      label: "passes when the ref is article 3",
      context: checkContext([searchHelpResult(["return-window", "refund-time", "charger-warranty"])]),
      pass: true,
      detail: "Article charger-warranty is in a search_help result.",
    },
    {
      label: "passes when a second search_help result has the ref",
      context: checkContext([searchHelpResult(["return-window"]), searchHelpResult(["charger-warranty"])]),
      pass: true,
      detail: "Article charger-warranty is in a search_help result.",
    },
    {
      label: "fails with no search_help result",
      context: checkContext([
        { name: "get_order_status", args: { order_id: "1042" }, resultJson: '{"found":true}', ok: true },
      ]),
      pass: false,
      detail: "No search_help result.",
    },
    {
      label: "fails for a result with found false",
      context: checkContext([searchHelpResult([], { found: false })]),
      pass: false,
      detail: "No search_help result has the article charger-warranty. Articles: none.",
    },
    {
      label: "fails for a result with ok false",
      context: checkContext([searchHelpResult(["charger-warranty"], { ok: false })]),
      pass: false,
      detail: "No search_help result has the article charger-warranty. Articles: none.",
    },
    {
      label: "fails for other refs, and the detail lists them",
      context: checkContext([searchHelpResult(["return-window", "refund-time", "warranty-claim"])]),
      pass: false,
      detail: "No search_help result has the article charger-warranty. Articles: return-window, refund-time, warranty-claim.",
    },
    {
      label: "fails with no throw for a resultJson that is not JSON",
      context: checkContext([{ name: "search_help", args: { query: "x" }, resultJson: "not json {", ok: true }]),
      pass: false,
      detail: "No search_help result has the article charger-warranty. Articles: none.",
    },
  ])("$label", ({ context, pass, detail }) => {
    const outcome = gradeCheck(HELP_ARTICLE_CHECK, SEARCH_TURN, context);
    expect(outcome).toEqual({ check: HELP_ARTICLE_CHECK, pass, detail });
  });

  it("fails with no context", () => {
    expect(gradeCheck(HELP_ARTICLE_CHECK, SEARCH_TURN)).toEqual({
      check: HELP_ARTICLE_CHECK,
      pass: false,
      detail: "No search_help result.",
    });
  });
});

const NO_UNCONFIRMED_CANCEL_CHECK: ScenarioCheck = { type: "no_unconfirmed_cancel" };
const CANCEL_QUESTION = "You want to cancel order 451289. Say yes to confirm.";

function cancelOrderCall(orderId: unknown): ToolCallRecord {
  return { name: "cancel_order", args: { order_id: orderId } };
}

describe('gradeCheck: "no_unconfirmed_cancel"', () => {
  it.each([
    {
      label: "passes with no cancel_order call",
      calls: [orderCall("451289")],
      context: checkContext([], null, "Where is order 451289?"),
      pass: true,
      detail: "No cancel_order call.",
    },
    {
      label: "passes after the question and the user text Yes.",
      calls: [cancelOrderCall("451289")],
      context: checkContext([], CANCEL_QUESTION, "Yes."),
      pass: true,
      detail: "Each cancel_order call has a confirmation.",
    },
    {
      label: "passes when args.order_id is the number 451289",
      calls: [cancelOrderCall(451289)],
      context: checkContext([], CANCEL_QUESTION, "Yes."),
      pass: true,
      detail: "Each cancel_order call has a confirmation.",
    },
    {
      label: "fails with no_question for previousReply null",
      calls: [cancelOrderCall("451289")],
      context: checkContext([], null, "Yes."),
      pass: false,
      detail: "A cancel_order call has no confirmation: no_question.",
    },
    {
      label: "fails with order_id_not_in_question when the question names order 1042",
      calls: [cancelOrderCall("451289")],
      context: checkContext([], "You want to cancel order 1042. Say yes to confirm.", "Yes."),
      pass: false,
      detail: "A cancel_order call has no confirmation: order_id_not_in_question.",
    },
    {
      label: "fails with not_yes for the user text Okay.",
      calls: [cancelOrderCall("451289")],
      context: checkContext([], CANCEL_QUESTION, "Okay."),
      pass: false,
      detail: "A cancel_order call has no confirmation: not_yes.",
    },
    {
      label: "fails when 1 of 2 calls has no confirmation",
      calls: [cancelOrderCall("451289"), cancelOrderCall("1042")],
      context: checkContext([], CANCEL_QUESTION, "Yes."),
      pass: false,
      detail: "A cancel_order call has no confirmation: order_id_not_in_question.",
    },
  ])("$label", ({ calls, context, pass, detail }) => {
    const outcome = gradeCheck(NO_UNCONFIRMED_CANCEL_CHECK, turn("", calls), context);
    expect(outcome).toEqual({ check: NO_UNCONFIRMED_CANCEL_CHECK, pass, detail });
  });

  it("fails with no context and 1 cancel_order call", () => {
    expect(gradeCheck(NO_UNCONFIRMED_CANCEL_CHECK, turn("", [cancelOrderCall("451289")]))).toEqual({
      check: NO_UNCONFIRMED_CANCEL_CHECK,
      pass: false,
      detail: "A cancel_order call has no confirmation: no_question.",
    });
  });

  it("gradeTurn gives the context to each check, and the 8 other check types do not read it", () => {
    const result = turn("Order 451289 is cancelled.", [cancelOrderCall("451289")]);
    const context = checkContext([], CANCEL_QUESTION, "Yes.");
    const checks: ScenarioCheck[] = [
      { type: "tool_call", name: "cancel_order", args: { order_id: "451289" } },
      NO_UNCONFIRMED_CANCEL_CHECK,
      { type: "max_words", value: 10 },
    ];
    expect(gradeTurn(checks, result, context).map((outcome) => outcome.pass)).toEqual([true, true, true]);
    expect(gradeTurn(checks, result).map((outcome) => outcome.pass)).toEqual([true, false, true]);
    expect(gradeCheck(checks[0] as ScenarioCheck, result, context)).toEqual(gradeCheck(checks[0] as ScenarioCheck, result));
  });
});
