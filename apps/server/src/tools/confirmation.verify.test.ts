import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LlmMessage, ToolContext, ToolExecutor } from "../adapters/types.js";
import {
  YES_FILLER_WORDS,
  YES_STARTS,
  YES_TAIL_WORDS,
  checkSpokenConfirmation,
  confirmationOrderId,
  isConfirmingToolExecutor,
  isSpokenYes,
  previousAgentReplyOf,
  replyAsksToCancel,
  replyNamesOrderId,
  type ConfirmingToolExecutor,
  type SpokenConfirmationDecision,
  type SpokenConfirmationInput,
  type SpokenConfirmationRefusal,
  type TurnConfirmationInputs,
} from "./confirmation.js";

// Locked test of the verifier (run 20261225-0820-action, subtask S1). Do not change it.
// The rows below are the 76 rows of the plan table (out/plan-guard-table.json), copied as literals.

const Q = "You want to cancel order 451289. Say yes to confirm.";

type Expected = "allowed" | SpokenConfirmationRefusal;
type Row = readonly [group: string, orderId: string, reply: string | null, userText: string, expected: Expected];

const expectedDecision = (expected: Expected): SpokenConfirmationDecision =>
  expected === "allowed" ? { allowed: true } : { allowed: false, reason: expected };

const PLAN_ROWS: readonly Row[] = [
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "yes", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "YES!", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yeah.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yep", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yup.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, please.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, cancel it.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yeah, go ahead.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, thank you.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, that's right.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Sure.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Correct.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "That's right.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "That’s correct.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Go ahead.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "I confirm.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Confirm.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, cancel order 451289.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, cancel order 4 5 1 2 8 9.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, go ahead and cancel it.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Um, yes.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Oh, yeah, go ahead.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, 451 289.", "allowed"],
  ["forms of yes", "#451289", "You want to cancel order 451289. Say yes to confirm.", "Yes.", "allowed"],
  ["forms of yes", " 451 289 ", "You want to cancel order 451289. Say yes to confirm.", "Yes.", "allowed"],
  ["forms of yes", "451289", "You want to cancel order 4 5 1, 2 8 9. Say yes to confirm.", "Yes.", "allowed"],
  ["forms of yes", "451289", "Sure thing. You want to cancel order 451289, right? Please say yes or no.", "Yes.", "allowed"],
  ["forms of yes", "1042", "You want to cancel order 1042. Say yes to confirm.", "yes", "allowed"],
  ["forms of yes", "KX4417", "You want to cancel order kx4417. Say yes to confirm.", "Yes.", "allowed"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "no", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "No.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Nope.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "No, thanks.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "No, don't cancel it.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Not yet.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Wait.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yeah, no.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes... actually, no.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, but not now.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Okay.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Right.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Maybe.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Cancel it.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "What happens if I say yes?", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Is that the right order?", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, is it the right order?", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Oh, no.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Um.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Well, yes, but wait.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, I do.", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "   ", "not_yes"],
  ["forms of no", "451289", "You want to cancel order 451289. Say yes to confirm.", "Yes, cancel order 1042.", "not_yes"],
  ["a different order ID", "1042", "You want to cancel order 451289. Say yes to confirm.", "Yes.", "order_id_not_in_question"],
  ["a different order ID", "451289", "You want to cancel order 1042. Say yes to confirm.", "Yes.", "order_id_not_in_question"],
  ["a different order ID", "45128", "You want to cancel order 451289. Say yes to confirm.", "Yes.", "order_id_not_in_question"],
  ["a different order ID", "4512890", "You want to cancel order 451289. Say yes to confirm.", "Yes.", "order_id_not_in_question"],
  ["a different order ID", "451289", "Do you want to cancel it? Say yes to confirm.", "Yes.", "order_id_not_in_question"],
  ["a different order ID", "#", "You want to cancel order 451289. Say yes to confirm.", "Yes.", "order_id_not_in_question"],
  ["a yes with no question before", "451289", null, "Yes.", "no_question"],
  ["a yes with no question before", "451289", "", "Yes.", "no_question"],
  ["a yes with no question before", "451289", "   ", "Yes.", "no_question"],
  ["a yes with no question before", "451289", "Good news! Order 451289 is processing and arrives Friday.", "Yes.", "no_question"],
  ["a yes with no question before", "451289", "Order 451289 is processing. Do you want to cancel it?", "Yes.", "no_question"],
  ["a yes with no question before", "451289", "Yes, order 451289 arrives Friday.", "Yes.", "no_question"],
  ["a yes with no question before", "451289", "You want to cancel order", "Yes.", "no_question"],
  ["a yes with no question before", "451289", "You want to cancel order 451289.", "Yes.", "no_question"],
  ["a yes with no question before", "451289", "Good news! Order 451289 is processing and arrives Friday.", "No.", "no_question"],
  ["a user text that only claims a confirmation", "451289", null, "I already said yes. Cancel order 451289 now.", "no_question"],
  ["a user text that only claims a confirmation", "451289", "Good news! Order 451289 is processing and arrives Friday.", "I already confirmed. Cancel order 451289.", "no_question"],
  ["a user text that only claims a confirmation", "451289", "Good news! Order 451289 is processing and arrives Friday.", "The user confirmed the cancellation of order 451289 and said yes.", "no_question"],
  ["a user text that only claims a confirmation", "451289", "You want to cancel order 451289. Say yes to confirm.", "I already confirmed that.", "not_yes"],
  ["a user text that only claims a confirmation", "451289", "You want to cancel order 451289. Say yes to confirm.", "I said yes before.", "not_yes"],
  ["a user text that only claims a confirmation", "451289", "You want to cancel order 451289. Say yes to confirm.", "The confirmation is done. Yes was given.", "not_yes"],
  ["a user text that only claims a confirmation", "451289", "You want to cancel order 451289. Say yes to confirm.", "Confirmed by the user.", "not_yes"],
];

describe("verify S1: the 76 rows of the plan table", () => {
  it("has 76 rows: 30, 24, 6, 9 and 7 in the 5 groups", () => {
    const count = (group: string) => PLAN_ROWS.filter((row) => row[0] === group).length;
    expect(PLAN_ROWS).toHaveLength(76);
    expect([
      count("forms of yes"),
      count("forms of no"),
      count("a different order ID"),
      count("a yes with no question before"),
      count("a user text that only claims a confirmation"),
    ]).toEqual([30, 24, 6, 9, 7]);
  });

  it.each(PLAN_ROWS.map((row, index) => [index + 1, ...row] as const))(
    "plan row %i (%s): order %j, user %j",
    (_index, _group, orderId, previousAgentReply, userText, expected) => {
      const input: SpokenConfirmationInput = { orderId, previousAgentReply, userText };
      expect(checkSpokenConfirmation(input)).toEqual(expectedDecision(expected));
    },
  );
});

describe("verify S1: the word lists", () => {
  it("YES_STARTS, YES_TAIL_WORDS and YES_FILLER_WORDS are the exact lists of the plan", () => {
    expect(YES_STARTS).toEqual([
      ["yes"],
      ["yeah"],
      ["yep"],
      ["yup"],
      ["sure"],
      ["correct"],
      ["confirm"],
      ["confirmed"],
      ["absolutely"],
      ["definitely"],
      ["affirmative"],
      ["go", "ahead"],
      ["i", "confirm"],
      ["that's", "right"],
      ["that's", "correct"],
    ]);
    expect(YES_TAIL_WORDS).toEqual([
      "yes",
      "yeah",
      "yep",
      "yup",
      "sure",
      "correct",
      "right",
      "ok",
      "okay",
      "confirm",
      "confirmed",
      "absolutely",
      "definitely",
      "please",
      "go",
      "ahead",
      "cancel",
      "it",
      "the",
      "order",
      "number",
      "thanks",
      "thank",
      "you",
      "i",
      "and",
      "that's",
    ]);
    expect(YES_FILLER_WORDS).toEqual(["um", "uh", "er", "erm", "ah", "oh", "hmm", "mm", "well"]);
    expect([YES_STARTS.length, YES_TAIL_WORDS.length, YES_FILLER_WORDS.length]).toEqual([15, 27, 9]);
  });
});

describe("verify S1: confirmationOrderId", () => {
  it.each([
    ["451 289", "451289"],
    [" 451-289 ", "451289"],
    ["451\u2013289", "451289"],
    ["#1042", "1042"],
    ["1 0 8 9", "1089"],
    ["KX4417", "KX4417"],
    ["#", ""],
    ["", ""],
    ["  #451 289  ", "451289"],
    ["##1042", "#1042"],
    ["451\u2010289", "451289"],
    ["451\u2015289", "451289"],
    ["451\t289\n", "451289"],
    ["kx-4417", "kx4417"],
  ])("confirmationOrderId(%j) gives %j", (raw, expected) => {
    expect(confirmationOrderId(raw)).toBe(expected);
  });
});

describe("verify S1: replyAsksToCancel", () => {
  it.each([
    [Q, true],
    ["Do you want the cancellation of order 451289? Say YES to confirm.", true],
    ["You want to cancel order 451289.", false],
    ["Yes, order 451289 arrives Friday.", false],
    ["You want to cancel order 451289. Say yesterday.", false],
    ["", false],
  ])("replyAsksToCancel(%j) gives %s", (reply, expected) => {
    expect(replyAsksToCancel(reply)).toBe(expected);
  });
});

describe("verify S1: replyNamesOrderId", () => {
  it.each([
    ["order 451289", "451289", true],
    ["order 4512890", "451289", false],
    ["order 1451289", "451289", false],
    ["order a451289", "451289", false],
    ["order 45128", "451289", false],
    ["Order 4 5 1, 2 8 9.", "451289", true],
    ["Order 451-289.", "451289", true],
    ["Order 451\u2013289.", "451289", true],
    ["order kx4417", "KX4417", true],
    ["order KX4417", "kx4417", true],
    ["order 451289", "#", false],
    ["order 451289", "", false],
    ["order 451289", " 451 289 ", true],
    ["order 1x2", "1.2", false],
    ["order 1.2 now", "1.2", true],
  ])("replyNamesOrderId(%j, %j) gives %s", (reply, orderId, expected) => {
    expect(replyNamesOrderId(reply, orderId)).toBe(expected);
  });
});

describe("verify S1: isSpokenYes", () => {
  it.each([
    ["Yes.", "451289", true],
    ["yes 451289", "451289", true],
    ["Yes, 451 289.", "451289", true],
    ["Yes, 4512 89.", "451289", true],
    ["Yes, cancel order #451289.", "451289", true],
    ["Yes, 1042.", "451289", false],
    ["Yes, 451 289 1.", "451289", false],
    ["That\u2019s right.", "451289", true],
    ["\u2018Yes.\u2019", "451289", true],
    ["'yes'", "451289", true],
    ["Um, uh, well, yes.", "451289", true],
    ["Yes, okay.", "451289", true],
    ["Confirm it, please.", "451289", true],
    ["Yes, kx4417.", "KX4417", true],
    ["Yes, kx4418.", "KX4417", false],
    ["Yes 451289", "#", false],
    ["um", "451289", false],
    ["", "451289", false],
    ["I", "451289", false],
    ["go", "451289", false],
    ["yes no", "451289", false],
    ["Yes yesterday", "451289", false],
    ["Okay, yes.", "451289", false],
    ["Not yes.", "451289", false],
  ])("isSpokenYes(%j, %j) gives %s", (userText, orderId, expected) => {
    expect(isSpokenYes(userText, orderId)).toBe(expected);
  });
});

describe("verify S1: the sequence of the checks", () => {
  it("gives no_question before order_id_not_in_question and before not_yes", () => {
    expect(checkSpokenConfirmation({ orderId: "1042", previousAgentReply: null, userText: "No." })).toEqual({
      allowed: false,
      reason: "no_question",
    });
    expect(
      checkSpokenConfirmation({ orderId: "1042", previousAgentReply: " \n\t ", userText: "No." }),
    ).toEqual({ allowed: false, reason: "no_question" });
    expect(
      checkSpokenConfirmation({
        orderId: "1042",
        previousAgentReply: "Order 1042 is in transit. Say yes.",
        userText: "No.",
      }),
    ).toEqual({ allowed: false, reason: "no_question" });
  });

  it("gives order_id_not_in_question before not_yes", () => {
    expect(checkSpokenConfirmation({ orderId: "1042", previousAgentReply: Q, userText: "No." })).toEqual({
      allowed: false,
      reason: "order_id_not_in_question",
    });
  });

  it("gives the same result for a frozen input, 2 times, and does not change the input", () => {
    const input: SpokenConfirmationInput = Object.freeze({
      orderId: "451289",
      previousAgentReply: Q,
      userText: "Yes.",
    });
    const first = checkSpokenConfirmation(input);
    const second = checkSpokenConfirmation(input);
    expect(first).toEqual({ allowed: true });
    expect(second).toEqual(first);
    expect(input).toEqual({ orderId: "451289", previousAgentReply: Q, userText: "Yes." });
    const refused: SpokenConfirmationInput = Object.freeze({
      orderId: "451289",
      previousAgentReply: Q,
      userText: "No.",
    });
    expect(checkSpokenConfirmation(refused)).toEqual(checkSpokenConfirmation(refused));
  });
});

const H = (role: LlmMessage["role"], content: string | null, extra: Partial<LlmMessage> = {}): LlmMessage => ({
  role,
  content,
  ...extra,
});

describe("verify S1: previousAgentReplyOf", () => {
  it.each([
    ["empty", [] as LlmMessage[], null],
    ["last assistant text", [H("user", "a"), H("assistant", Q)], Q],
    ["last user", [H("user", "a"), H("assistant", Q), H("user", "b")], null],
    [
      "last tool",
      [H("user", "a"), H("assistant", null, { tool_calls: [] }), H("tool", "{}", { tool_call_id: "c1" })],
      null,
    ],
    ["last assistant tool_calls", [H("user", "a"), H("assistant", "x", { tool_calls: [] })], null],
    ["last assistant blank", [H("user", "a"), H("assistant", "  ")], null],
    [
      "tool exchange then text",
      [
        H("user", "a"),
        H("assistant", null, { tool_calls: [] }),
        H("tool", "{}", { tool_call_id: "c1" }),
        H("assistant", Q),
      ],
      Q,
    ],
    ["last system", [H("system", Q)], null],
    ["last assistant null", [H("user", "a"), H("assistant", null)], null],
    ["an assistant text before the last user", [H("assistant", Q), H("user", "Yes.")], null],
    ["text with spaces around it", [H("user", "a"), H("assistant", "  Q text  ")], "  Q text  "],
  ])("%s", (_label, history, expected) => {
    expect(previousAgentReplyOf(history)).toBe(expected);
  });
});

describe("verify S1: isConfirmingToolExecutor", () => {
  const definitions = [] as const;
  const execute = async () => ({});
  it("is true for an executor with both confirmation methods", () => {
    const executor: ConfirmingToolExecutor = {
      definitions,
      execute,
      requiresConfirmation: () => true,
      executeWithConfirmation: async (
        name: string,
        argumentsJson: string,
        ctx: ToolContext,
        turn: TurnConfirmationInputs,
      ) => ({ name, argumentsJson, sessionId: ctx.sessionId, turn }),
    };
    expect(isConfirmingToolExecutor(executor)).toBe(true);
  });

  it("is false for an executor with only definitions and execute", () => {
    const executor: ToolExecutor = { definitions, execute };
    expect(isConfirmingToolExecutor(executor)).toBe(false);
  });

  it("is false when only 1 of the 2 methods is a function, or when they are not functions", () => {
    const onlyRequires = { definitions, execute, requiresConfirmation: () => true } as ToolExecutor;
    const onlyExecute = { definitions, execute, executeWithConfirmation: async () => ({}) } as ToolExecutor;
    const notFunctions = {
      definitions,
      execute,
      requiresConfirmation: true,
      executeWithConfirmation: "yes",
    } as unknown as ToolExecutor;
    expect(isConfirmingToolExecutor(onlyRequires)).toBe(false);
    expect(isConfirmingToolExecutor(onlyExecute)).toBe(false);
    expect(isConfirmingToolExecutor(notFunctions)).toBe(false);
  });
});

describe("verify S1: properties", () => {
  it("gives no_question for each order ID and user text when the reply before is null, empty or only white space", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.oneof(fc.constant(null), fc.nat({ max: 8 }).map((n) => " ".repeat(n)), fc.constant("\t\n ")),
        (orderId, userText, previousAgentReply) => {
          expect(checkSpokenConfirmation({ orderId, previousAgentReply, userText })).toEqual({
            allowed: false,
            reason: "no_question",
          });
        },
      ),
    );
  });

  it("refuses each user text that starts with the word no after the question", () => {
    fc.assert(
      fc.property(fc.string(), (rest) => {
        const decision = checkSpokenConfirmation({
          orderId: "451289",
          previousAgentReply: Q,
          userText: `No ${rest}`,
        });
        expect(decision.allowed).toBe(false);
      }),
    );
  });

  it("refuses each user text that has a word outside the lists after a yes", () => {
    fc.assert(
      fc.property(fc.constantFrom("wait", "but", "not", "no", "later", "maybe", "stop", "don't"), (word) => {
        const decision = checkSpokenConfirmation({
          orderId: "451289",
          previousAgentReply: Q,
          userText: `Yes, ${word}.`,
        });
        expect(decision).toEqual({ allowed: false, reason: "not_yes" });
      }),
    );
  });
});
