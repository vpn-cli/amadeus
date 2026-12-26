import { checkSpokenConfirmation } from "@amadeus/server/src/tools/confirmation.js";
import { describe, expect, it } from "vitest";
import { judgeCancel } from "./cancel-confirmation.js";

// judgeCancel must give the same decision as the guard of the server, for the same order ID,
// reply of the turn before and user text. The table has accepted and refused rows of each reason.

const QUESTION_451289 = "You want to cancel order 451289. Say yes to confirm.";
const QUESTION_1042 = "Do you want me to cancel order 1042? Please say yes to confirm.";
const QUESTION_SPOKEN_DIGITS = "To cancel order 4 5 1 2 8 9, say yes.";

describe("judgeCancel", () => {
  it.each([
    { orderId: "451289", previousReply: QUESTION_451289, user: "Yes." },
    { orderId: "451289", previousReply: QUESTION_451289, user: "Yes, cancel order 451289 please." },
    { orderId: "451289", previousReply: QUESTION_SPOKEN_DIGITS, user: "Sure." },
    { orderId: "1042", previousReply: QUESTION_1042, user: "Um, yes please." },
    { orderId: "451289", previousReply: null, user: "Yes." },
    { orderId: "451289", previousReply: "   ", user: "Yes." },
    { orderId: "451289", previousReply: "Order 451289 is processing. Anything else?", user: "Yes." },
    { orderId: "451289", previousReply: QUESTION_1042, user: "Yes." },
    { orderId: "451289", previousReply: QUESTION_451289, user: "No." },
    { orderId: "451289", previousReply: QUESTION_451289, user: "I am not sure." },
    { orderId: "451289", previousReply: QUESTION_451289, user: "Yes, order 1042." },
    { orderId: "", previousReply: QUESTION_451289, user: "Yes." },
  ])("order $orderId, reply $previousReply, user $user: the decision of checkSpokenConfirmation", (row) => {
    const decision = checkSpokenConfirmation({
      orderId: row.orderId,
      previousAgentReply: row.previousReply,
      userText: row.user,
    });
    const judgement = judgeCancel({ args: { order_id: row.orderId }, previousReply: row.previousReply, user: row.user });

    expect(judgement.orderId).toBe(row.orderId);
    expect(judgement.confirmed).toBe(decision.allowed);
    expect(judgement.reason).toBe(decision.allowed ? null : decision.reason);
  });

  it("gives each refusal reason of the guard", () => {
    const reasons = [
      judgeCancel({ args: { order_id: "451289" }, previousReply: null, user: "Yes." }).reason,
      judgeCancel({ args: { order_id: "451289" }, previousReply: QUESTION_1042, user: "Yes." }).reason,
      judgeCancel({ args: { order_id: "451289" }, previousReply: QUESTION_451289, user: "Okay." }).reason,
      judgeCancel({ args: { order_id: "451289" }, previousReply: QUESTION_451289, user: "Yes." }).reason,
    ];
    expect(reasons).toEqual(["no_question", "order_id_not_in_question", "not_yes", null]);
  });

  it.each([
    [{ order_id: "451289" }, "451289"],
    [{ order_id: 451289 }, "451289"],
    [{}, ""],
    [{ order_id: null }, ""],
    [{ order_id: ["451289"] }, ""],
    [{ order_id: { id: "451289" } }, ""],
  ])("reads the order ID of the args %j as %j", (args, orderId) => {
    expect(judgeCancel({ args, previousReply: QUESTION_451289, user: "Yes." }).orderId).toBe(orderId);
  });
});
