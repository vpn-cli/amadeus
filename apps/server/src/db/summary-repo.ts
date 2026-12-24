import { eq } from "drizzle-orm";
import {
  CALL_SUMMARY_REASONS,
  type CallSummaryOrder,
  type CallSummaryReason,
  type CallSummaryRecord,
} from "../summary/types.js";
import type { AppDb } from "./client.js";
import { callSummaries } from "./schema.js";

type CallSummaryRow = typeof callSummaries.$inferSelect;

function isReason(value: string | null): value is CallSummaryReason {
  return (CALL_SUMMARY_REASONS as readonly (string | null)[]).includes(value);
}

/**
 * Writes and reads the call summary of a session. Each session has a maximum
 * of one row: the first insert wins, and a second insert changes nothing.
 */
export class CallSummaryRepository {
  readonly #db: AppDb;

  constructor(db: AppDb) {
    this.#db = db;
  }

  /**
   * Writes the row of the record. Returns false and changes nothing when the
   * session already has a row. Throws when the session ID is not in sessions.
   */
  insert(record: CallSummaryRecord): boolean {
    const common = {
      sessionId: record.sessionId,
      status: record.status,
      model: record.model,
      promptVersion: record.promptVersion,
      createdAt: record.createdAt,
    };
    const values =
      record.status === "ok"
        ? {
            ...common,
            intent: record.fields.intent,
            ordersJson: JSON.stringify(record.fields.orders),
            result: record.fields.result,
            followUp: record.fields.follow_up,
            reason: null,
          }
        : {
            ...common,
            intent: null,
            ordersJson: null,
            result: null,
            followUp: null,
            reason: record.reason,
          };
    const inserted = this.#db
      .insert(callSummaries)
      .values(values)
      .onConflictDoNothing({ target: callSummaries.sessionId })
      .returning({ sessionId: callSummaries.sessionId })
      .all();
    return inserted.length === 1;
  }

  /** The record of the session, or null when the session has no row. */
  get(sessionId: string): CallSummaryRecord | null {
    const row = this.#db
      .select()
      .from(callSummaries)
      .where(eq(callSummaries.sessionId, sessionId))
      .get();
    return row === undefined ? null : toRecord(row);
  }
}

function toRecord(row: CallSummaryRow): CallSummaryRecord {
  const common = {
    sessionId: row.sessionId,
    model: row.model,
    promptVersion: row.promptVersion,
    createdAt: row.createdAt,
  };
  if (row.status === "ok") {
    if (row.intent === null || row.ordersJson === null || row.result === null) {
      throw new Error(`call_summaries row ${row.sessionId} has status ok and no fields`);
    }
    return {
      ...common,
      status: "ok",
      fields: {
        intent: row.intent,
        orders: JSON.parse(row.ordersJson) as CallSummaryOrder[],
        result: row.result,
        follow_up: row.followUp,
      },
      reason: null,
    };
  }
  if (!isReason(row.reason)) {
    throw new Error(
      `call_summaries row ${row.sessionId} has status ${row.status} and no valid reason`,
    );
  }
  return { ...common, status: row.status, fields: null, reason: row.reason };
}
