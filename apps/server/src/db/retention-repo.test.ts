import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseHandle } from "./client.js";
import { SessionRetentionRepository } from "./retention-repo.js";

// Locked test of the verifier (run 20261228-0202-retain, subtask S3).

const CHILD_TABLES = [
  "turns",
  "tool_calls",
  "turn_metrics",
  "errors",
  "turn_usage",
  "call_summaries",
] as const;

const ID_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const ID_C = "cccccccc-3333-4333-8333-cccccccccccc";
const ID_D = "dddddddd-4444-4444-8444-dddddddddddd";
const ID_E = "eeeeeeee-5555-4555-8555-eeeeeeeeeeee";
const UNKNOWN = "ffffffff-6666-4666-8666-ffffffffffff";

const LIMIT = 1_699_395_200_000;
/** A maxRows value that is larger than each row count of these tests. */
const ALL = 1000;

const handles: DatabaseHandle[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) {
    handle.close();
  }
});

function open(): DatabaseHandle {
  const handle = openDatabase(":memory:");
  handles.push(handle);
  return handle;
}

function insertSession(
  client: DatabaseSync,
  id: string,
  startedAt: number,
  endedAt: number | null,
): void {
  client
    .prepare(
      "INSERT INTO sessions (id, started_at, ended_at, end_reason, timezone, config_json) VALUES (?, ?, ?, ?, 'UTC', '{}')",
    )
    .run(id, startedAt, endedAt, endedAt === null ? null : "user_end_call");
}

/** 2 turns, and 1 row in each other child table. */
function insertChildren(client: DatabaseSync, id: string, at: number): void {
  const turn = client.prepare(
    "INSERT INTO turns (session_id, turn_id, role, kind, text, spoken_text, played_ms, interrupted, heard_estimated, created_at) VALUES (?, 1, ?, 'reply', ?, NULL, NULL, 0, 0, ?)",
  );
  turn.run(id, "user", "user text", at);
  turn.run(id, "agent", "agent text", at);
  client
    .prepare(
      "INSERT INTO tool_calls (session_id, turn_id, name, args_json, result_json, ok, duration_ms, created_at) VALUES (?, 1, 'get_menu', '{}', '{}', 1, 12.5, ?)",
    )
    .run(id, at);
  client.prepare("INSERT INTO turn_metrics (session_id, turn_id, outcome) VALUES (?, 1, 'ok')").run(id);
  client
    .prepare(
      "INSERT INTO errors (session_id, turn_id, stage, code, message, recoverable, at) VALUES (?, 1, 'llm', 'test_code', 'test error', 1, ?)",
    )
    .run(id, at);
  client
    .prepare("INSERT INTO turn_usage (session_id, turn_id, stage, adapter, model) VALUES (?, 1, 'llm', 'fake', 'test-model')")
    .run(id);
  client
    .prepare(
      "INSERT INTO call_summaries (session_id, status, model, prompt_version, reason, created_at) VALUES (?, 'skipped', 'test-model', 'v1', 'test', ?)",
    )
    .run(id, at);
}

function count(client: DatabaseSync, sql: string, ...params: string[]): number {
  const row = client.prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? Number.NaN);
}

function childCounts(client: DatabaseSync, id: string): number[] {
  return CHILD_TABLES.map((table) =>
    count(client, `SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`, id),
  );
}

describe("SessionRetentionRepository", () => {
  it("deleteSessions deletes the sessions row and, by the cascade, its rows in the 6 child tables", () => {
    const handle = open();
    insertSession(handle.client, ID_A, LIMIT - 60_000, LIMIT - 1);
    insertChildren(handle.client, ID_A, LIMIT - 60_000);
    insertSession(handle.client, ID_B, LIMIT - 60_000, LIMIT - 1);
    insertChildren(handle.client, ID_B, LIMIT - 60_000);
    handle.client.prepare("INSERT INTO daily_call_counts (day, count) VALUES (?, ?)").run("2023-11-07", 3);
    expect(childCounts(handle.client, ID_A)).toEqual([2, 1, 1, 1, 1, 1]);
    expect(childCounts(handle.client, ID_B)).toEqual([2, 1, 1, 1, 1, 1]);

    const repo = new SessionRetentionRepository(handle.db);
    expect(repo.deleteSessions([ID_A])).toBe(1);

    expect(count(handle.client, "SELECT COUNT(*) AS n FROM sessions WHERE id = ?", ID_A)).toBe(0);
    expect(childCounts(handle.client, ID_A)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(count(handle.client, "SELECT COUNT(*) AS n FROM sessions WHERE id = ?", ID_B)).toBe(1);
    expect(childCounts(handle.client, ID_B)).toEqual([2, 1, 1, 1, 1, 1]);
    expect(count(handle.client, "SELECT COUNT(*) AS n FROM daily_call_counts")).toBe(1);
    expect(
      count(handle.client, "SELECT SUM(count) AS n FROM daily_call_counts WHERE day = ?", "2023-11-07"),
    ).toBe(3);
  });

  it("deleteSessions returns 0 for an empty list and does not count an unknown ID", () => {
    const handle = open();
    insertSession(handle.client, ID_A, LIMIT - 60_000, LIMIT - 1);
    insertSession(handle.client, ID_B, LIMIT - 60_000, LIMIT - 1);
    const repo = new SessionRetentionRepository(handle.db);
    expect(repo.deleteSessions([])).toBe(0);
    expect(repo.deleteSessions([UNKNOWN])).toBe(0);
    expect(count(handle.client, "SELECT COUNT(*) AS n FROM sessions")).toBe(2);
    expect(repo.deleteSessions([ID_A, UNKNOWN, ID_B])).toBe(2);
    expect(count(handle.client, "SELECT COUNT(*) AS n FROM sessions")).toBe(0);
  });

  it("listSessionTimesBefore uses a strict limit for ended_at and, when ended_at is null, for started_at", () => {
    const handle = open();
    insertSession(handle.client, ID_A, LIMIT - 60_000, LIMIT); // ended exactly at the limit: not listed
    insertSession(handle.client, ID_B, LIMIT - 60_000, LIMIT - 1); // ended 1 ms before the limit: listed
    insertSession(handle.client, ID_C, LIMIT - 1, null); // no end, started 1 ms before the limit: listed
    insertSession(handle.client, ID_D, LIMIT, null); // no end, started exactly at the limit: not listed
    insertSession(handle.client, ID_E, LIMIT - 10 * 86_400_000, LIMIT + 1); // old start, recent end: not listed
    const repo = new SessionRetentionRepository(handle.db);
    const rows = repo.listSessionTimesBefore(LIMIT, ALL);
    expect(rows.map((row) => row.id).sort()).toEqual([ID_B, ID_C].sort());
    expect(rows.find((row) => row.id === ID_B)).toEqual({
      id: ID_B,
      startedAt: LIMIT - 60_000,
      endedAt: LIMIT - 1,
    });
    expect(rows.find((row) => row.id === ID_C)).toEqual({ id: ID_C, startedAt: LIMIT - 1, endedAt: null });
  });

  it("listSessionTimesBefore orders the rows by COALESCE(ended_at, started_at), then by id", () => {
    const handle = open();
    insertSession(handle.client, ID_C, LIMIT - 60_000, LIMIT - 1);
    insertSession(handle.client, ID_B, LIMIT - 10 * 86_400_000, LIMIT - 5);
    insertSession(handle.client, ID_A, LIMIT - 5, null);
    insertSession(handle.client, ID_D, LIMIT - 200, LIMIT - 100);
    const repo = new SessionRetentionRepository(handle.db);
    expect(repo.listSessionTimesBefore(LIMIT, ALL).map((row) => row.id)).toEqual([ID_D, ID_A, ID_B, ID_C]);
  });

  it("listSessionTimesBefore returns an empty list for an empty table", () => {
    const handle = open();
    expect(new SessionRetentionRepository(handle.db).listSessionTimesBefore(LIMIT, ALL)).toEqual([]);
  });

  it("listSessionTimesBefore gives only the oldest maxRows rows (a LIMIT in the select)", () => {
    const handle = open();
    insertSession(handle.client, ID_C, LIMIT - 60_000, LIMIT - 1);
    insertSession(handle.client, ID_B, LIMIT - 10 * 86_400_000, LIMIT - 5);
    insertSession(handle.client, ID_A, LIMIT - 5, null);
    insertSession(handle.client, ID_D, LIMIT - 200, LIMIT - 100);
    insertSession(handle.client, ID_E, LIMIT, null); // started exactly at the limit: not listed
    const repo = new SessionRetentionRepository(handle.db);
    expect(repo.listSessionTimesBefore(LIMIT, 2).map((row) => row.id)).toEqual([ID_D, ID_A]);
    expect(repo.listSessionTimesBefore(LIMIT, 1).map((row) => row.id)).toEqual([ID_D]);
    expect(repo.listSessionTimesBefore(LIMIT, 4).map((row) => row.id)).toEqual([ID_D, ID_A, ID_B, ID_C]);
    expect(repo.listSessionTimesBefore(LIMIT, 5)).toHaveLength(4);
  });

  it("deleteSessions does not wait for the write lock of another connection, and keeps the busy_timeout of the connection", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "retention-lock-"));
    const handle = openDatabase(path.join(dir, "lock.db"));
    const other = new DatabaseSync(path.join(dir, "lock.db"));
    try {
      insertSession(handle.client, ID_A, LIMIT - 60_000, LIMIT - 1);
      const busy = () => Number(Object.values(handle.client.prepare("PRAGMA busy_timeout").get()!)[0]);
      expect(busy()).toBe(5000);
      const repo = new SessionRetentionRepository(handle.db);
      other.exec("BEGIN IMMEDIATE");

      const t0 = performance.now();
      let thrown: unknown;
      try {
        repo.deleteSessions([ID_A]);
      } catch (err) {
        thrown = err;
      }
      // Drizzle wraps the SQLite error ("Failed query: ..."); its cause is SQLITE_BUSY.
      expect(thrown).toBeInstanceOf(Error);
      expect(String((thrown as Error).cause)).toMatch(/database is locked/);
      // The busy_timeout of openDatabase is 5000 ms; the batch must not wait for it.
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(busy()).toBe(5000);

      other.exec("ROLLBACK");
      expect(repo.deleteSessions([ID_A])).toBe(1);
      expect(busy()).toBe(5000);
    } finally {
      other.close();
      handle.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("listSessionTimesBefore sends the LIMIT to SQLite", () => {
    const handle = open();
    const statements: string[] = [];
    const prepare = handle.client.prepare.bind(handle.client);
    handle.client.prepare = ((sqlText: string) => {
      statements.push(sqlText);
      return prepare(sqlText);
    }) as typeof handle.client.prepare;
    new SessionRetentionRepository(handle.db).listSessionTimesBefore(LIMIT, 3);
    const select = statements.find((text) => text.includes("from \"sessions\""));
    expect(select).toBeDefined();
    expect(select!).toMatch(/limit \?$/i);
  });
});
