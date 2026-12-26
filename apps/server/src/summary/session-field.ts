import type { GetSessionResponse } from "@amadeus/protocol";
import type { CallSummaryRecord } from "./types.js";

/** A stored summary in the form of the key summary of GET /sessions/:id. */
export type SessionSummaryField = NonNullable<GetSessionResponse["summary"]>;

/**
 * The value of the key summary of GET /sessions/:id. It is null when no summary is
 * stored. Else it has the fields of the body of GET /sessions/:id/summary, with no session_id.
 */
export function toSessionSummaryField(
  record: CallSummaryRecord | null,
): SessionSummaryField | null {
  if (record === null) {
    return null;
  }
  return {
    status: record.status,
    intent: record.fields?.intent ?? null,
    orders:
      record.fields === null
        ? null
        : record.fields.orders.map((order) => ({
            order_id: order.order_id,
            status: order.status,
          })),
    result: record.fields?.result ?? null,
    follow_up: record.fields?.follow_up ?? null,
    model: record.model,
    prompt_version: record.promptVersion,
    reason: record.reason,
    created_at: record.createdAt,
  };
}
