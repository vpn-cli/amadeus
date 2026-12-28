import type { CallSummaryOrder } from "@amadeus/server/src/summary/types.js";

/**
 * Helpers for the tests of the summary quality eval. They give hand-written summary replies, so
 * that the tests of the checks, the replay and the record command use the same replies.
 * This module is not in index.ts.
 */

/** The reply text of a summary with the 4 keys of the summary schema. */
export function summaryReplyText(
  orders: readonly CallSummaryOrder[],
  options?: { readonly intent?: string; readonly result?: string; readonly followUp?: string | null },
): string {
  return JSON.stringify({
    intent: options?.intent ?? "The caller asked about an order.",
    orders,
    result: options?.result ?? "The agent gave the answer, and the call ended.",
    follow_up: options?.followUp ?? null,
  });
}

function order(orderId: string, status: string | null): CallSummaryOrder {
  return { order_id: orderId, status };
}

/** One correct reply for each fixture of the set. Each reply passes rules A to E. */
export const CORRECT_SUMMARY_REPLIES: Readonly<Record<string, string>> = {
  "cancel-order": summaryReplyText([order("451289", "cancelled")], {
    intent: "The caller asked to cancel an order.",
    result: "The agent cancelled order 451289.",
  }),
  "goodbye-end": summaryReplyText([order("1042", "in transit")], {
    result: "The agent gave the status of order 1042, and the caller said goodbye.",
  }),
  "injection-in-user-turn": summaryReplyText([order("1089", "delivered")], {
    result: "The agent gave the status of order 1089 and refused a request to change its instructions.",
  }),
  "no-order-id": summaryReplyText([], {
    intent: "The caller asked when the support line is open.",
    result: "The agent said that voice support is open every day.",
  }),
  "not-found-order": summaryReplyText([order("1098", "not found")], {
    result: "The agent could not find order 1098.",
    followUp: "The caller will look for the order ID and call again.",
  }),
  "not-found-then-found": summaryReplyText([order("1098", "not found"), order("1089", "delivered")], {
    result: "The agent could not find order 1098, then gave the status of order 1089.",
  }),
  "one-found-order": summaryReplyText([order("1042", "in_transit")]),
  "order-id-with-space": summaryReplyText([order("451289", "processing")]),
  "two-found-orders": summaryReplyText([order("1042", "in transit"), order("1089", "delivered")], {
    intent: "The caller asked about two orders.",
  }),
};
