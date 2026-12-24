/**
 * Types and constants of the call summary. A call summary is one LLM request after the
 * call ends. It writes the intent, the orders, the result and the follow-up of the call.
 */

/** The outcome of a summary. A row exists only after the outcome. */
export const CALL_SUMMARY_STATUSES = ["ok", "failed", "skipped"] as const;
export type CallSummaryStatus = (typeof CALL_SUMMARY_STATUSES)[number];

/**
 * The reason of a summary that is not "ok". The status "skipped" has the reason
 * "no_user_turn". The status "failed" has one of the other 4 reasons.
 */
export const CALL_SUMMARY_REASONS = [
  "no_user_turn",
  "invalid_reply",
  "llm_error",
  "timeout",
  "shutdown",
] as const;
export type CallSummaryReason = (typeof CALL_SUMMARY_REASONS)[number];

/** One order ID that the call named, with its status if the call gave it. */
export interface CallSummaryOrder {
  readonly order_id: string;
  readonly status: string | null;
}

/** The 4 fields of a parsed summary reply. */
export interface CallSummaryFields {
  readonly intent: string;
  readonly orders: readonly CallSummaryOrder[];
  readonly result: string;
  readonly follow_up: string | null;
}

/** The stored summary of one session. createdAt is epoch time in ms. */
export type CallSummaryRecord =
  | {
      readonly sessionId: string;
      readonly status: "ok";
      readonly fields: CallSummaryFields;
      readonly reason: null;
      readonly model: string;
      readonly promptVersion: string;
      readonly createdAt: number;
    }
  | {
      readonly sessionId: string;
      readonly status: "failed" | "skipped";
      readonly fields: null;
      readonly reason: CallSummaryReason;
      readonly model: string;
      readonly promptVersion: string;
      readonly createdAt: number;
    };

/** The turn ID of the usage row of a summary request. Real turns start at 1. */
export const SUMMARY_USAGE_TURN_ID = 0;
