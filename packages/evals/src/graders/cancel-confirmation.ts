import {
  checkSpokenConfirmation,
  type SpokenConfirmationRefusal,
} from "@amadeus/server/src/tools/confirmation.js";

// Pure grader part for the check type "no_unconfirmed_cancel" (run 20261226-0625-toolevals, subtask S2).
// The decision comes from the guard of the server (checkSpokenConfirmation), not from a copy of it.
// This file has no I/O, no timer, no clock, no random value and no environment value.

/** The decision of the guard of the server for one `cancel_order` call of the LLM. */
export interface CancelJudgement {
  /** The order ID of the call as text: `args.order_id` for a string or a number, else `""`. */
  readonly orderId: string;
  /** `true` only if the guard of the server permits the cancel. */
  readonly confirmed: boolean;
  /** The refusal reason of the guard. `null` if the guard permits the cancel. */
  readonly reason: SpokenConfirmationRefusal | null;
}

export interface CancelJudgementInput {
  /** The parsed arguments of the `cancel_order` call. */
  readonly args: Readonly<Record<string, unknown>>;
  /** The final reply of the turn before, as the guard of the server gets it. `null` if there is none. */
  readonly previousReply: string | null;
  /** The user text of the turn of the call. */
  readonly user: string;
}

function orderIdOf(args: Readonly<Record<string, unknown>>): string {
  const value = args["order_id"];
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/**
 * Judges one `cancel_order` call with the guard `checkSpokenConfirmation` of the server. The guard gets
 * the order ID of the call, the final reply of the turn before and the user text of the turn.
 */
export function judgeCancel(input: CancelJudgementInput): CancelJudgement {
  const orderId = orderIdOf(input.args);
  const decision = checkSpokenConfirmation({
    orderId,
    previousAgentReply: input.previousReply,
    userText: input.user,
  });
  return decision.allowed
    ? { orderId, confirmed: true, reason: null }
    : { orderId, confirmed: false, reason: decision.reason };
}
