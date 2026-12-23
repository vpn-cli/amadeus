import { eq, sql } from "drizzle-orm";
import type { AppDb } from "./client.js";
import { dailyCallCounts } from "./schema.js";

/**
 * Stores the count of calls for each UTC day in SQLite, so the daily call
 * limit is correct after a server restart. The caller gives the day key
 * ("YYYY-MM-DD"); this class does not examine its form.
 */
export class DailyCallRepository {
  readonly #db: AppDb;

  constructor(db: AppDb) {
    this.#db = db;
  }

  /** The count of the day. 0 when the day has no row. */
  getCount(day: string): number {
    const row = this.#db
      .select({ count: dailyCallCounts.count })
      .from(dailyCallCounts)
      .where(eq(dailyCallCounts.day, day))
      .get();
    return row?.count ?? 0;
  }

  /**
   * Adds 1 to the count of the day. Makes the row with count 1 when the day
   * has no row. Returns the new count.
   */
  increment(day: string): number {
    const row = this.#db
      .insert(dailyCallCounts)
      .values({ day, count: 1 })
      .onConflictDoUpdate({
        target: dailyCallCounts.day,
        set: { count: sql`${dailyCallCounts.count} + 1` },
      })
      .returning({ count: dailyCallCounts.count })
      .get();
    return row.count;
  }
}
