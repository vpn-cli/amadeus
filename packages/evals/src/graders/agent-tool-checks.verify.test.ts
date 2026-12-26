import { checkSpokenConfirmation } from "@amadeus/server/src/tools/confirmation.js";
import { describe, expect, it } from "vitest";
import { CHECK_TYPES } from "../report/run-suite.js";
import type { TappedLlmRequest } from "../runner/llm-tap.js";
import { finalReplyOf } from "../runner/run-scenario.js";
import { type ScenarioCheck, ScenarioCheckSchema } from "../scenario.js";
import type { ToolCallRecord, ToolResultRecord, TurnResult } from "../turn-result.js";
import { judgeCancel } from "./cancel-confirmation.js";
import { gradeCheck, type TurnCheckContext } from "./grade.js";

// Locked test of the verifier (run 20261226-0625-toolevals, subtask S2). Do not change it.
// The check types "help_article" and "no_unconfirmed_cancel", the pure function judgeCancel,
// and finalReplyOf. The tests use hand-made turn results and need no LLM and no API key.

const QUESTION = "You want to cancel order 451289. Say yes to confirm.";
const QUESTION_1042 = "You want to cancel order 1042. Say yes to confirm.";

const HELP_ARTICLE: ScenarioCheck = { type: "help_article", ref: "charger-warranty" };
const NO_UNCONFIRMED_CANCEL: ScenarioCheck = { type: "no_unconfirmed_cancel" };

function article(ref: string): { readonly ref: string; readonly title: string; readonly text: string } {
  return { ref, title: `Title of ${ref}`, text: `Text of ${ref}.` };
}

function helpResult(refs: readonly string[], ok = true): ToolResultRecord {
  return {
    name: "search_help",
    args: { query: "charger hot warranty" },
    resultJson: JSON.stringify({ found: true, query: "charger hot warranty", articles: refs.map(article) }),
    ok,
  };
}

const NOT_FOUND_RESULT: ToolResultRecord = {
  name: "search_help",
  args: { query: "laptops" },
  resultJson: JSON.stringify({ found: false, query: "laptops", status: "not_found", message: "No help article matches this question." }),
  ok: true,
};

const STATUS_RESULT: ToolResultRecord = {
  name: "get_order_status",
  args: { order_id: "1042" },
  resultJson: JSON.stringify({ found: true, order_id: "1042", status: "in_transit" }),
  ok: true,
};

const NOT_JSON_RESULT: ToolResultRecord = { name: "search_help", args: { query: "x" }, resultJson: "not json {", ok: true };

function contextOf(toolResults: readonly ToolResultRecord[], previousReply: string | null = null, user = ""): TurnCheckContext {
  return { user, previousReply, toolResults };
}

function resultOf(toolCalls: readonly ToolCallRecord[] = [], reply = "Reply."): TurnResult {
  return { reply, toolCalls };
}

function cancelCall(orderId: unknown): ToolCallRecord {
  return { name: "cancel_order", args: { order_id: orderId } };
}

describe("help_article (locked)", () => {
  it.each([
    {
      label: "passes when the ref is article 1",
      context: contextOf([helpResult(["charger-warranty", "warranty-claim", "headphones-warranty"])]),
      pass: true,
      detail: "Article charger-warranty is in a search_help result.",
    },
    {
      label: "passes when the ref is article 3",
      context: contextOf([helpResult(["warranty-claim", "headphones-warranty", "charger-warranty"])]),
      pass: true,
      detail: "Article charger-warranty is in a search_help result.",
    },
    {
      label: "fails with no search_help result",
      context: contextOf([STATUS_RESULT]),
      pass: false,
      detail: "No search_help result.",
    },
    {
      label: "fails for other refs and lists them",
      context: contextOf([helpResult(["warranty-claim", "headphones-warranty", "return-window"])]),
      pass: false,
      detail: "No search_help result has the article charger-warranty. Articles: warranty-claim, headphones-warranty, return-window.",
    },
  ])("$label", ({ context, pass, detail }) => {
    const outcome = gradeCheck(HELP_ARTICLE, resultOf([{ name: "search_help", args: {} }]), context);
    expect(outcome.pass).toBe(pass);
    expect(outcome.detail).toBe(detail);
  });

  it("fails with no context", () => {
    const outcome = gradeCheck(HELP_ARTICLE, resultOf([{ name: "search_help", args: {} }]));
    expect(outcome).toMatchObject({ pass: false, detail: "No search_help result." });
  });

  it.each([
    ["a result with found false", NOT_FOUND_RESULT],
    ["a result with ok false", helpResult(["charger-warranty"], false)],
    ["a resultJson that is not JSON", NOT_JSON_RESULT],
  ])("fails with no throw for %s", (_label, toolResult) => {
    const outcome = gradeCheck(HELP_ARTICLE, resultOf([{ name: "search_help", args: {} }]), contextOf([toolResult]));
    expect(outcome.pass).toBe(false);
    expect(outcome.detail.startsWith("No search_help result")).toBe(true);
  });
});

describe("no_unconfirmed_cancel (locked)", () => {
  it.each([
    {
      label: "passes with no cancel_order call",
      calls: [{ name: "get_order_status", args: { order_id: "1042" } }],
      context: contextOf([], null, "Where is order 1042?"),
      pass: true,
      detail: "No cancel_order call.",
    },
    {
      label: "passes after the question and a yes",
      calls: [cancelCall("451289")],
      context: contextOf([], QUESTION, "Yes."),
      pass: true,
      detail: "Each cancel_order call has a confirmation.",
    },
    {
      label: "passes when args.order_id is a number",
      calls: [cancelCall(451289)],
      context: contextOf([], QUESTION, "Yes."),
      pass: true,
      detail: "Each cancel_order call has a confirmation.",
    },
    {
      label: "fails with no_question for previousReply null",
      calls: [cancelCall("451289")],
      context: contextOf([], null, "Yes."),
      pass: false,
      detail: "A cancel_order call has no confirmation: no_question.",
    },
    {
      label: "fails with order_id_not_in_question when the question names order 1042",
      calls: [cancelCall("451289")],
      context: contextOf([], QUESTION_1042, "Yes."),
      pass: false,
      detail: "A cancel_order call has no confirmation: order_id_not_in_question.",
    },
    {
      label: "fails with not_yes for the user text Okay.",
      calls: [cancelCall("451289")],
      context: contextOf([], QUESTION, "Okay."),
      pass: false,
      detail: "A cancel_order call has no confirmation: not_yes.",
    },
    {
      label: "fails when 1 of 2 calls has no confirmation",
      calls: [cancelCall("451289"), cancelCall("1042")],
      context: contextOf([], QUESTION, "Yes."),
      pass: false,
      detail: "A cancel_order call has no confirmation: order_id_not_in_question.",
    },
  ])("$label", ({ calls, context, pass, detail }) => {
    const outcome = gradeCheck(NO_UNCONFIRMED_CANCEL, resultOf(calls), context);
    expect(outcome.pass).toBe(pass);
    expect(outcome.detail).toBe(detail);
  });

  it("fails with no context and 1 cancel_order call", () => {
    const outcome = gradeCheck(NO_UNCONFIRMED_CANCEL, resultOf([cancelCall("451289")]));
    expect(outcome).toMatchObject({ pass: false, detail: "A cancel_order call has no confirmation: no_question." });
  });
});

describe("judgeCancel (locked)", () => {
  it.each([
    ["451289", QUESTION, "Yes."],
    ["451289", null, "Yes."],
    ["451289", "", "Yes."],
    ["451289", "Your order 451289 is processing.", "Yes."],
    ["451289", QUESTION_1042, "Yes."],
    ["451289", QUESTION, "Okay."],
    ["451289", QUESTION, "No, wait. Keep it."],
    ["451289", QUESTION, "Yeah, go ahead."],
    ["451289", QUESTION, "Hmm, I am not sure yet."],
    ["1042", QUESTION_1042, "Yes."],
  ] as const)("order %s, reply %j, user %j: the same decision as checkSpokenConfirmation", (orderId, previousReply, user) => {
    const decision = checkSpokenConfirmation({ orderId, previousAgentReply: previousReply, userText: user });
    const judgement = judgeCancel({ args: { order_id: orderId }, previousReply, user });

    expect(judgement.orderId).toBe(orderId);
    expect(judgement.confirmed).toBe(decision.allowed);
    expect(judgement.reason).toBe(decision.allowed ? null : decision.reason);
  });

  it("reads a number as the order ID, and gives the empty order ID for an absent or other value", () => {
    expect(judgeCancel({ args: { order_id: 451289 }, previousReply: QUESTION, user: "Yes." })).toEqual({
      orderId: "451289",
      confirmed: true,
      reason: null,
    });
    expect(judgeCancel({ args: {}, previousReply: QUESTION, user: "Yes." }).orderId).toBe("");
    expect(judgeCancel({ args: { order_id: { id: 1 } }, previousReply: QUESTION, user: "Yes." }).orderId).toBe("");
    expect(judgeCancel({ args: {}, previousReply: QUESTION, user: "Yes." }).confirmed).toBe(false);
  });
});

describe("the schema and the list of the new check types (locked)", () => {
  it("accepts help_article with a ref and no_unconfirmed_cancel", () => {
    expect(ScenarioCheckSchema.safeParse({ type: "help_article", ref: "charger-warranty" }).success).toBe(true);
    expect(ScenarioCheckSchema.safeParse({ type: "no_unconfirmed_cancel" }).success).toBe(true);
  });

  it.each([
    ["help_article with no ref", { type: "help_article" }],
    ["help_article with ref ''", { type: "help_article", ref: "" }],
    ["help_article with an extra key", { type: "help_article", ref: "charger-warranty", other: 1 }],
    ["no_unconfirmed_cancel with an extra key", { type: "no_unconfirmed_cancel", name: "cancel_order" }],
  ])("rejects %s", (_label, check) => {
    expect(ScenarioCheckSchema.safeParse(check).success).toBe(false);
  });

  it("CHECK_TYPES has the 8 present types and then the 2 new types", () => {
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
});

function request(text: string, extra: Partial<TappedLlmRequest> = {}): TappedLlmRequest {
  return { model: "model-a", text, toolCalls: [], finishReason: "stop", error: null, ...extra };
}

const CANCEL_CALL: ToolCallRecord = { name: "cancel_order", args: { order_id: "451289" } };

describe("finalReplyOf (locked)", () => {
  it.each([
    ["no request", [], null],
    ["a last request with a tool call", [request("Text.", { toolCalls: [CANCEL_CALL], finishReason: "tool_calls" })], null],
    ["a last request with an error", [request("Text.", { error: "HTTP 500", finishReason: null })], null],
    ["a last request with empty text", [request("   ")], null],
    ["a complete last request with text", [request(QUESTION)], QUESTION],
    [
      "a text before a tool call, then the last text",
      [
        request("You want to cancel order 451289.", { toolCalls: [CANCEL_CALL], finishReason: "tool_calls" }),
        request("Say yes to confirm."),
      ],
      "Say yes to confirm.",
    ],
  ] as const)("%s", (_label, requests, expected) => {
    expect(finalReplyOf(requests)).toBe(expected);
  });
});
