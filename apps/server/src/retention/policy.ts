/**
 * Pure retention policy. It selects the expired sessions rows and the expired call records
 * from plain data and a given `nowMs`. It does no I/O, starts no timer and does not read the clock.
 * The sweep module reads the data, calls `selectExpired` and deletes the selected items.
 *
 * "Older than the limit" means value < limit (strict). The limit is `nowMs - days * MS_PER_DAY`.
 */

/** The count of milliseconds in one day. */
export const MS_PER_DAY = 86_400_000;

/** The times of one sessions row, in wall ms (the columns started_at and ended_at). */
export interface SessionTimes {
  readonly id: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
}

/** The modification time of one record file, in wall ms. There is one entry for each file. */
export interface RecordFileTime {
  readonly sessionId: string;
  readonly mtimeMs: number;
}

export interface RetentionInput {
  readonly nowMs: number;
  /** The value of DATA_RETENTION_DAYS. A value that is not more than 0 selects nothing. */
  readonly days: number;
  readonly sessions: readonly SessionTimes[];
  readonly recordFiles: readonly RecordFileTime[];
  /** The IDs of the sessions that are open in this server (live sessions and open recorders). */
  readonly openSessionIds: ReadonlySet<string>;
}

export interface RetentionSelection {
  /** The expired sessions rows, oldest first by (endedAt ?? startedAt), then by id. */
  readonly sessionIds: readonly string[];
  /** The session IDs of the expired records, each one time, oldest first by the newest mtime, then by ID. */
  readonly recordSessionIds: readonly string[];
}

/** The limit of the retention: an item that is older than this value (value < limit) is expired. */
export function retentionLimitMs(nowMs: number, days: number): number {
  return nowMs - days * MS_PER_DAY;
}

interface Keyed {
  readonly id: string;
  readonly key: number;
}

/** Sorts by key ascending, then by id in code unit order. */
function sortedIds(items: Keyed[]): string[] {
  items.sort((a, b) => {
    if (a.key !== b.key) return a.key - b.key;
    if (a.id < b.id) return -1;
    return a.id > b.id ? 1 : 0;
  });
  return items.map((item) => item.id);
}

/** True when a sessions row is expired. The open set applies only to a row with no endedAt. */
function sessionExpired(session: SessionTimes, limit: number, open: ReadonlySet<string>): boolean {
  if (session.endedAt !== null) return session.endedAt < limit;
  return session.startedAt < limit && !open.has(session.id);
}

/** Selects the expired sessions rows and the expired records. The input does not change. */
export function selectExpired(input: RetentionInput): RetentionSelection {
  if (!(input.days > 0)) return { sessionIds: [], recordSessionIds: [] };
  const limit = retentionLimitMs(input.nowMs, input.days);
  const open = input.openSessionIds;

  const sessions: Keyed[] = input.sessions
    .filter((session) => sessionExpired(session, limit, open))
    .map((session) => ({ id: session.id, key: session.endedAt ?? session.startedAt }));

  const newest = new Map<string, number>();
  for (const file of input.recordFiles) {
    const current = newest.get(file.sessionId);
    if (current === undefined || file.mtimeMs > current) newest.set(file.sessionId, file.mtimeMs);
  }
  const records: Keyed[] = [];
  for (const [id, mtimeMs] of newest) {
    if (mtimeMs < limit && !open.has(id)) records.push({ id, key: mtimeMs });
  }

  return { sessionIds: sortedIds(sessions), recordSessionIds: sortedIds(records) };
}
