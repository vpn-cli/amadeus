import { describe, expect, it } from "vitest";
import {
  MS_PER_DAY,
  retentionLimitMs,
  selectExpired,
  type RecordFileTime,
  type RetentionSelection,
  type SessionTimes,
} from "./policy.js";

// Locked test of the verifier (run 20261228-0202-retain, subtask S2).
// "Older than the limit" means value < limit (strict).

const NOW = 1_700_000_000_000;
const DAYS = 7;
const LIMIT = 1_699_395_200_000;

const ID_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const ID_C = "cccccccc-3333-4333-8333-cccccccccccc";
const ID_D = "dddddddd-4444-4444-8444-dddddddddddd";

const NONE: ReadonlySet<string> = new Set<string>();

function files(sessionId: string, ...mtimes: number[]): RecordFileTime[] {
  return mtimes.map((mtimeMs) => ({ sessionId, mtimeMs }));
}

interface PolicyCase {
  readonly name: string;
  readonly days: number;
  readonly sessions: readonly SessionTimes[];
  readonly recordFiles: readonly RecordFileTime[];
  readonly open: ReadonlySet<string>;
  readonly expected: RetentionSelection;
}

const CASES: readonly PolicyCase[] = [
  {
    name: "days 0: nothing is expired, also a session and a record of 365 days before NOW",
    days: 0,
    sessions: [{ id: ID_A, startedAt: NOW - 365 * MS_PER_DAY - 60_000, endedAt: NOW - 365 * MS_PER_DAY }],
    recordFiles: files(ID_A, NOW - 365 * MS_PER_DAY),
    open: NONE,
    expected: { sessionIds: [], recordSessionIds: [] },
  },
  {
    name: "a negative days value: nothing is expired",
    days: -1,
    sessions: [{ id: ID_A, startedAt: NOW - 365 * MS_PER_DAY - 60_000, endedAt: NOW - 365 * MS_PER_DAY }],
    recordFiles: files(ID_A, NOW - 365 * MS_PER_DAY),
    open: NONE,
    expected: { sessionIds: [], recordSessionIds: [] },
  },
  {
    name: "endedAt exactly at the limit: not expired",
    days: DAYS,
    sessions: [{ id: ID_A, startedAt: LIMIT - 60_000, endedAt: LIMIT }],
    recordFiles: [],
    open: NONE,
    expected: { sessionIds: [], recordSessionIds: [] },
  },
  {
    name: "endedAt 1 ms older than the limit: expired",
    days: DAYS,
    sessions: [{ id: ID_A, startedAt: LIMIT - 60_000, endedAt: LIMIT - 1 }],
    recordFiles: [],
    open: NONE,
    expected: { sessionIds: [ID_A], recordSessionIds: [] },
  },
  {
    name: "endedAt recent and startedAt 10 days older than the limit: not expired (endedAt counts)",
    days: DAYS,
    sessions: [{ id: ID_A, startedAt: LIMIT - 10 * MS_PER_DAY, endedAt: NOW - 1 }],
    recordFiles: [],
    open: NONE,
    expected: { sessionIds: [], recordSessionIds: [] },
  },
  {
    name: "endedAt older than the limit and the ID in the open set: expired (the open set does not apply)",
    days: DAYS,
    sessions: [{ id: ID_A, startedAt: LIMIT - 60_000, endedAt: LIMIT - 1 }],
    recordFiles: [],
    open: new Set([ID_A]),
    expected: { sessionIds: [ID_A], recordSessionIds: [] },
  },
  {
    name: "endedAt null, startedAt 1 ms older than the limit and the session open: not expired",
    days: DAYS,
    sessions: [{ id: ID_A, startedAt: LIMIT - 1, endedAt: null }],
    recordFiles: [],
    open: new Set([ID_A]),
    expected: { sessionIds: [], recordSessionIds: [] },
  },
  {
    name: "endedAt null, startedAt 1 ms older than the limit and not open: expired",
    days: DAYS,
    sessions: [{ id: ID_A, startedAt: LIMIT - 1, endedAt: null }],
    recordFiles: [],
    open: NONE,
    expected: { sessionIds: [ID_A], recordSessionIds: [] },
  },
  {
    name: "endedAt null, startedAt exactly at the limit and not open: not expired",
    days: DAYS,
    sessions: [{ id: ID_A, startedAt: LIMIT, endedAt: null }],
    recordFiles: [],
    open: NONE,
    expected: { sessionIds: [], recordSessionIds: [] },
  },
  {
    name: "record: the newest mtime exactly at the limit: not expired",
    days: DAYS,
    sessions: [],
    recordFiles: files(ID_B, LIMIT - 5 * MS_PER_DAY, LIMIT),
    open: NONE,
    expected: { sessionIds: [], recordSessionIds: [] },
  },
  {
    name: "record: all 3 files 1 ms older than the limit, with an expired sessions row: both expired",
    days: DAYS,
    sessions: [{ id: ID_B, startedAt: LIMIT - 60_000, endedAt: LIMIT - 1 }],
    recordFiles: files(ID_B, LIMIT - 1, LIMIT - 1, LIMIT - 1),
    open: NONE,
    expected: { sessionIds: [ID_B], recordSessionIds: [ID_B] },
  },
  {
    name: "record: one file 1 ms older than the limit and one file at NOW: not expired (the newest mtime counts)",
    days: DAYS,
    sessions: [],
    recordFiles: files(ID_B, LIMIT - 1, NOW),
    open: NONE,
    expected: { sessionIds: [], recordSessionIds: [] },
  },
  {
    name: "record: files of an open session 1 ms older than the limit: not expired",
    days: DAYS,
    sessions: [],
    recordFiles: files(ID_B, LIMIT - 1, LIMIT - 1),
    open: new Set([ID_B]),
    expected: { sessionIds: [], recordSessionIds: [] },
  },
  {
    name: "record: files 1 ms older than the limit and no sessions row: expired",
    days: DAYS,
    sessions: [],
    recordFiles: files(ID_B, LIMIT - 1),
    open: NONE,
    expected: { sessionIds: [], recordSessionIds: [ID_B] },
  },
];

describe("retention policy", () => {
  it("MS_PER_DAY is 86_400_000 and retentionLimitMs is nowMs - days * MS_PER_DAY", () => {
    expect(MS_PER_DAY).toBe(86_400_000);
    expect(retentionLimitMs(1_700_000_000_000, 7)).toBe(1_699_395_200_000);
    expect(retentionLimitMs(1_700_000_000_000, 0)).toBe(1_700_000_000_000);
    expect(retentionLimitMs(NOW, DAYS)).toBe(LIMIT);
  });

  // The title is the full case name: "%s" of a string is not cut short, "$name" is cut at 40 characters.
  it.each(CASES.map((c): [string, PolicyCase] => [c.name, c]))(
    "%s",
    (_name, { days, sessions, recordFiles, open, expected }) => {
      expect(
        selectExpired({ nowMs: NOW, days, sessions, recordFiles, openSessionIds: open }),
      ).toEqual(expected);
    },
  );

  it("sorts sessionIds oldest first by (endedAt ?? startedAt), then by id", () => {
    const sessions: SessionTimes[] = [
      { id: ID_C, startedAt: LIMIT - 60_000, endedAt: LIMIT - 1 },
      { id: ID_B, startedAt: LIMIT - 10 * MS_PER_DAY, endedAt: LIMIT - 5 },
      { id: ID_A, startedAt: LIMIT - 5, endedAt: null },
      { id: ID_D, startedAt: LIMIT - 200, endedAt: LIMIT - 100 },
      // Not expired: it must not be in the list.
      { id: "eeeeeeee-5555-4555-8555-eeeeeeeeeeee", startedAt: LIMIT - 60_000, endedAt: LIMIT },
    ];
    const result = selectExpired({
      nowMs: NOW,
      days: DAYS,
      sessions,
      recordFiles: [],
      openSessionIds: NONE,
    });
    expect(result.sessionIds).toEqual([ID_D, ID_A, ID_B, ID_C]);
    expect(result.recordSessionIds).toEqual([]);
  });

  it("gives each record session ID one time, sorted by its newest mtime, then by ID", () => {
    const recordFiles: RecordFileTime[] = [
      ...files(ID_C, LIMIT - 50, LIMIT - 1, LIMIT - 30),
      ...files(ID_B, LIMIT - 10),
      ...files(ID_A, LIMIT - 10, LIMIT - 20),
      // Not expired: its newest file is at NOW.
      ...files(ID_D, LIMIT - 100, NOW),
    ];
    const result = selectExpired({
      nowMs: NOW,
      days: DAYS,
      sessions: [],
      recordFiles,
      openSessionIds: NONE,
    });
    expect(result.recordSessionIds).toEqual([ID_A, ID_B, ID_C]);
    expect(result.sessionIds).toEqual([]);
  });

  it("does not change the input", () => {
    const sessions: SessionTimes[] = [
      { id: ID_B, startedAt: LIMIT - 60_000, endedAt: LIMIT - 2 },
      { id: ID_A, startedAt: LIMIT - 60_000, endedAt: LIMIT - 3 },
    ];
    const recordFiles: RecordFileTime[] = [...files(ID_B, LIMIT - 2), ...files(ID_A, LIMIT - 3)];
    const before = JSON.stringify({ sessions, recordFiles });
    selectExpired({ nowMs: NOW, days: DAYS, sessions, recordFiles, openSessionIds: NONE });
    expect(JSON.stringify({ sessions, recordFiles })).toBe(before);
  });
});
