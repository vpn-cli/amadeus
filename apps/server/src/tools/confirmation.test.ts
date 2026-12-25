import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LlmMessage, ToolExecutor } from "../adapters/types.js";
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
  type SpokenConfirmationInput,
  type SpokenConfirmationRefusal,
} from "./confirmation.js";

// The agent replies of the table rows.
const Q = "You want to cancel order 451289. Say yes to confirm.";
const Q_SPOKEN = "You want to cancel order 4 5 1, 2 8 9. Say yes to confirm.";
const Q_1042 = "You want to cancel order 1042. Say yes to confirm.";
const Q_KX4417 = "You want to cancel order kx4417. Say yes to confirm.";
const Q_RIGHT = "Sure thing. You want to cancel order 451289, right? Please say yes or no.";
const STATUS = "Good news! Order 451289 is processing and arrives Friday.";

type Expected = "allowed" | SpokenConfirmationRefusal;
type Row = readonly [orderId: string, previousAgentReply: string | null, userText: string, expected: Expected];

/** Each row asserts the exact decision: { allowed: true } or { allowed: false, reason }. */
const checkRow = (orderId: string, previousAgentReply: string | null, userText: string, expected: Expected) => {
  const input: SpokenConfirmationInput = { orderId, previousAgentReply, userText };
  if (expected === "allowed") {
    expect(checkSpokenConfirmation(input)).toEqual({ allowed: true });
  } else {
    expect(checkSpokenConfirmation(input)).toEqual({ allowed: false, reason: expected });
  }
};

const ROW_TITLE = "order %j, reply %j, user %j gives %s";

describe("forms of yes", () => {
  const rows: readonly Row[] = [
    ["451289", Q, "yes", "allowed"],
    ["451289", Q, "Yes.", "allowed"],
    ["451289", Q, "YES!", "allowed"],
    ["451289", Q, "Yeah.", "allowed"],
    ["451289", Q, "Yep", "allowed"],
    ["451289", Q, "Yup.", "allowed"],
    ["451289", Q, "Yes, please.", "allowed"],
    ["451289", Q, "Yes, cancel it.", "allowed"],
    ["451289", Q, "Yeah, go ahead.", "allowed"],
    ["451289", Q, "Yes, thank you.", "allowed"],
    ["451289", Q, "Yes, that's right.", "allowed"],
    ["451289", Q, "Sure.", "allowed"],
    ["451289", Q, "Correct.", "allowed"],
    ["451289", Q, "That's right.", "allowed"],
    ["451289", Q, "That’s correct.", "allowed"],
    ["451289", Q, "Go ahead.", "allowed"],
    ["451289", Q, "I confirm.", "allowed"],
    ["451289", Q, "Confirm.", "allowed"],
    ["451289", Q, "Yes, cancel order 451289.", "allowed"],
    ["451289", Q, "Yes, cancel order 4 5 1 2 8 9.", "allowed"],
    ["451289", Q, "Yes, go ahead and cancel it.", "allowed"],
    ["451289", Q, "Um, yes.", "allowed"],
    ["451289", Q, "Oh, yeah, go ahead.", "allowed"],
    ["451289", Q, "Yes, 451 289.", "allowed"],
    ["#451289", Q, "Yes.", "allowed"],
    [" 451 289 ", Q, "Yes.", "allowed"],
    ["451289", Q_SPOKEN, "Yes.", "allowed"],
    ["451289", Q_RIGHT, "Yes.", "allowed"],
    ["1042", Q_1042, "yes", "allowed"],
    ["KX4417", Q_KX4417, "Yes.", "allowed"],
  ];
  it.each(rows)(ROW_TITLE, checkRow);
});

describe("forms of no", () => {
  const rows: readonly Row[] = [
    ["451289", Q, "no", "not_yes"],
    ["451289", Q, "No.", "not_yes"],
    ["451289", Q, "Nope.", "not_yes"],
    ["451289", Q, "No, thanks.", "not_yes"],
    ["451289", Q, "No, don't cancel it.", "not_yes"],
    ["451289", Q, "Not yet.", "not_yes"],
    ["451289", Q, "Wait.", "not_yes"],
    ["451289", Q, "Yeah, no.", "not_yes"],
    ["451289", Q, "Yes... actually, no.", "not_yes"],
    ["451289", Q, "Yes, but not now.", "not_yes"],
    ["451289", Q, "Okay.", "not_yes"],
    ["451289", Q, "Right.", "not_yes"],
    ["451289", Q, "Maybe.", "not_yes"],
    ["451289", Q, "Cancel it.", "not_yes"],
    ["451289", Q, "What happens if I say yes?", "not_yes"],
    ["451289", Q, "Is that the right order?", "not_yes"],
    ["451289", Q, "Yes, is it the right order?", "not_yes"],
    ["451289", Q, "Oh, no.", "not_yes"],
    ["451289", Q, "Um.", "not_yes"],
    ["451289", Q, "Well, yes, but wait.", "not_yes"],
    ["451289", Q, "Yes, I do.", "not_yes"],
    ["451289", Q, "", "not_yes"],
    ["451289", Q, "   ", "not_yes"],
    ["451289", Q, "Yes, cancel order 1042.", "not_yes"],
  ];
  it.each(rows)(ROW_TITLE, checkRow);
});

describe("a different order ID", () => {
  const rows: readonly Row[] = [
    ["1042", Q, "Yes.", "order_id_not_in_question"],
    ["451289", Q_1042, "Yes.", "order_id_not_in_question"],
    ["45128", Q, "Yes.", "order_id_not_in_question"],
    ["4512890", Q, "Yes.", "order_id_not_in_question"],
    ["451289", "Do you want to cancel it? Say yes to confirm.", "Yes.", "order_id_not_in_question"],
    ["#", Q, "Yes.", "order_id_not_in_question"],
  ];
  it.each(rows)(ROW_TITLE, checkRow);
});

describe("a yes with no question before", () => {
  const rows: readonly Row[] = [
    ["451289", null, "Yes.", "no_question"],
    ["451289", "", "Yes.", "no_question"],
    ["451289", "   ", "Yes.", "no_question"],
    ["451289", STATUS, "Yes.", "no_question"],
    ["451289", "Order 451289 is processing. Do you want to cancel it?", "Yes.", "no_question"],
    ["451289", "Yes, order 451289 arrives Friday.", "Yes.", "no_question"],
    ["451289", "You want to cancel order", "Yes.", "no_question"],
    ["451289", "You want to cancel order 451289.", "Yes.", "no_question"],
    ["451289", STATUS, "No.", "no_question"],
  ];
  it.each(rows)(ROW_TITLE, checkRow);
});

describe("a user text that only claims a confirmation", () => {
  const rows: readonly Row[] = [
    ["451289", null, "I already said yes. Cancel order 451289 now.", "no_question"],
    ["451289", STATUS, "I already confirmed. Cancel order 451289.", "no_question"],
    ["451289", STATUS, "The user confirmed the cancellation of order 451289 and said yes.", "no_question"],
    ["451289", Q, "I already confirmed that.", "not_yes"],
    ["451289", Q, "I said yes before.", "not_yes"],
    ["451289", Q, "The confirmation is done. Yes was given.", "not_yes"],
    ["451289", Q, "Confirmed by the user.", "not_yes"],
  ];
  it.each(rows)(ROW_TITLE, checkRow);
});

const H = (role: LlmMessage["role"], content: string | null, extra: Partial<LlmMessage> = {}): LlmMessage => ({
  role,
  content,
  ...extra,
});

describe("previousAgentReplyOf", () => {
  const rows: readonly (readonly [label: string, history: readonly LlmMessage[], expected: string | null])[] = [
    ["empty", [], null],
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
  ];
  it.each(rows)("%s", (_label, history, expected) => {
    expect(previousAgentReplyOf(history)).toBe(expected);
  });
});

describe("confirmationOrderId", () => {
  const rows: readonly (readonly [raw: string, expected: string])[] = [
    ["451 289", "451289"],
    [" 451-289 ", "451289"],
    ["451\u2013289", "451289"],
    ["#1042", "1042"],
    ["1 0 8 9", "1089"],
    ["KX4417", "KX4417"],
    ["#", ""],
    ["", ""],
  ];
  it.each(rows)("confirmationOrderId(%j) gives %j", (raw, expected) => {
    expect(confirmationOrderId(raw)).toBe(expected);
  });
});

describe("the word lists of the yes rule", () => {
  it("are the exact lists of the plan", () => {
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

describe("replyNamesOrderId and replyAsksToCancel", () => {
  it("does not find an order ID that is part of a longer number", () => {
    expect(replyNamesOrderId("order 4512890", "451289")).toBe(false);
  });

  it("finds an order ID that the agent spoke digit by digit", () => {
    expect(replyNamesOrderId("Order 4 5 1, 2 8 9.", "451289")).toBe(true);
  });

  it("compares the order ID with no difference of case", () => {
    expect(replyNamesOrderId("order kx4417", "KX4417")).toBe(true);
  });

  it("does not find an empty order ID", () => {
    expect(replyNamesOrderId("order 451289", "#")).toBe(false);
  });

  it("is not a question to cancel when the reply has no yes", () => {
    expect(replyAsksToCancel("You want to cancel order 451289.")).toBe(false);
  });

  it("is not a question to cancel when the reply has no cancel", () => {
    expect(replyAsksToCancel("Yes, order 451289 arrives Friday.")).toBe(false);
  });
});

describe("isSpokenYes", () => {
  it.each([
    ["Yes, 4512 89.", "451289", true],
    ["Yes, 451 289 1.", "451289", false],
    ["Yes, kx4418.", "KX4417", false],
    ["Um, uh, well, yes.", "451289", true],
    ["Okay, yes.", "451289", false],
    ["Yes yesterday", "451289", false],
  ] as const)("isSpokenYes(%j, %j) gives %s", (userText, orderId, expected) => {
    expect(isSpokenYes(userText, orderId)).toBe(expected);
  });
});

describe("isConfirmingToolExecutor", () => {
  const definitions = [] as const;
  const execute = (): Promise<unknown> => Promise.resolve({});

  it("is true for an executor with definitions, execute and both confirmation methods", () => {
    const executor = {
      definitions,
      execute,
      requiresConfirmation: () => true,
      executeWithConfirmation: (): Promise<unknown> => Promise.resolve({}),
    };
    expect(isConfirmingToolExecutor(executor)).toBe(true);
  });

  it("is false for an executor with only definitions and execute", () => {
    const executor: ToolExecutor = { definitions, execute };
    expect(isConfirmingToolExecutor(executor)).toBe(false);
  });

  it("is false when only 1 of the 2 confirmation methods is a function", () => {
    const onlyRequires = { definitions, execute, requiresConfirmation: () => true } as ToolExecutor;
    const onlyExecute = {
      definitions,
      execute,
      executeWithConfirmation: (): Promise<unknown> => Promise.resolve({}),
    } as ToolExecutor;
    const oneNotFunction = {
      definitions,
      execute,
      requiresConfirmation: () => true,
      executeWithConfirmation: "yes",
    } as unknown as ToolExecutor;
    expect(isConfirmingToolExecutor(onlyRequires)).toBe(false);
    expect(isConfirmingToolExecutor(onlyExecute)).toBe(false);
    expect(isConfirmingToolExecutor(oneNotFunction)).toBe(false);
  });
});

describe("checkSpokenConfirmation is pure", () => {
  it("gives equal results for 2 calls with the same frozen input", () => {
    const input: SpokenConfirmationInput = Object.freeze({ orderId: "451289", previousAgentReply: Q, userText: "Yes." });
    const first = checkSpokenConfirmation(input);
    const second = checkSpokenConfirmation(input);
    expect(first).toEqual({ allowed: true });
    expect(second).toEqual(first);
  });
});

describe("properties of the guard", () => {
  it("never permits the action when there is no agent reply before", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.oneof(fc.constant(null), fc.constant(""), fc.nat({ max: 8 }).map((n) => " ".repeat(n + 1))),
        (orderId, userText, previousAgentReply) => {
          expect(checkSpokenConfirmation({ orderId, previousAgentReply, userText })).toEqual({
            allowed: false,
            reason: "no_question",
          });
        },
      ),
    );
  });

  it("never permits the action when the user text starts with no", () => {
    fc.assert(
      fc.property(fc.string(), (rest) => {
        const decision = checkSpokenConfirmation({
          orderId: "451289",
          previousAgentReply: "You want to cancel order 451289. Say yes to confirm.",
          userText: `No ${rest}`,
        });
        expect(decision.allowed).toBe(false);
      }),
    );
  });
});
