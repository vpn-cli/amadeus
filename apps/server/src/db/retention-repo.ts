import { and, asc, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { SessionTimes } from "../retention/policy.js";
import type { AppDb } from "./client.js";
import { sessions } from "./schema.js";

/**
 * Reads and deletes old sessions rows for the data retention rule.
 * A delete of a sessions row also deletes its rows in turns, tool_calls, turn_metrics,
 * errors, turn_usage and call_summaries (ON DELETE CASCADE, foreign_keys = ON in openDatabase).
 * This class never reads or changes daily_call_counts.
 */
export class SessionRetentionRepository {
  readonly #db: AppDb;

  constructor(db: AppDb) {
    this.#db = db;
  }

  /**
   * The oldest `maxRows` sessions rows that can be expired at `limitMs`: ended_at < limitMs, or no
   * ended_at and started_at < limitMs. Ordered by COALESCE(ended_at, started_at), then by id
   * (oldest first). The policy makes the final decision (for example, it keeps an open session).
   * `maxRows` is a positive integer: the select has a LIMIT, so it never reads the full table.
   */
  listSessionTimesBefore(limitMs: number, maxRows: number): SessionTimes[] {
    return this.#db
      .select({ id: sessions.id, startedAt: sessions.startedAt, endedAt: sessions.endedAt })
      .from(sessions)
      .where(
        or(
          and(isNotNull(sessions.endedAt), lt(sessions.endedAt, limitMs)),
          and(isNull(sessions.endedAt), lt(sessions.startedAt, limitMs)),
        ),
      )
      .orderBy(asc(sql`COALESCE(${sessions.endedAt}, ${sessions.startedAt})`), asc(sessions.id))
      .limit(maxRows)
      .all();
  }

  /**
   * Deletes the sessions rows of `ids` in one transaction. Returns the count of deleted rows.
   * An empty list returns 0, and an unknown ID counts 0. The sweep gives a short list (one
   * batch), because the transaction and its cascade run synchronously on the main thread.
   */
  deleteSessions(ids: readonly string[]): number {
    if (ids.length === 0) {
      return 0;
    }
    const unique = [...new Set(ids)];
    // The batch runs synchronously on the main thread. With the busy_timeout of openDatabase, a write
    // lock of another connection would stop the event loop for up to 5000 ms. So the batch does not
    // wait: it throws "database is locked" at once, and the next sweep tries again.
    const client = this.#db.$client;
    const before = busyTimeoutMs(client);
    client.exec("PRAGMA busy_timeout = 0");
    try {
      return this.#db.transaction((tx) => {
        const deleted = tx
          .delete(sessions)
          .where(inArray(sessions.id, unique))
          .returning({ id: sessions.id })
          .all();
        return deleted.length;
      });
    } finally {
      client.exec(`PRAGMA busy_timeout = ${before}`);
    }
  }
}

/** The busy_timeout of a connection, in ms. */
function busyTimeoutMs(client: AppDb["$client"]): number {
  const row = client.prepare("PRAGMA busy_timeout").get() as Record<string, unknown> | undefined;
  const value = Number(row === undefined ? 0 : Object.values(row)[0]);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}
