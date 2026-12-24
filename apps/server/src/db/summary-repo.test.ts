import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CallSummaryRecord } from "../summary/types.js";
import { openDatabase, type DatabaseHandle } from "./client.js";
import { TurnRepository } from "./repo.js";
import { CallSummaryRepository } from "./summary-repo.js";

const SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_SESSION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MISSING_SESSION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const OK_RECORD: CallSummaryRecord = {
  sessionId: SESSION_ID,
  status: "ok",
  fields: {
    intent: "Ask for the status of two orders",
    orders: [
      { order_id: "A-100", status: "delivered" },
      { order_id: "B-200", status: null },
    ],
    result: "The agent gave the status of A-100. B-200 was not found.",
    follow_up: null,
  },
  reason: null,
  model: "fake-model",
  promptVersion: "summary-v1",
  createdAt: 1_766_000_000_000,
};

describe("CallSummaryRepository", () => {
  const handles: DatabaseHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const handle of handles.splice(0)) {
      handle.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function openHandle(dbPath = ":memory:"): DatabaseHandle {
    const handle = openDatabase(dbPath);
    handles.push(handle);
    return handle;
  }

  function addSession(handle: DatabaseHandle, id: string): void {
    new TurnRepository(handle.db).createSession({
      id,
      startedAt: 1_766_000_000_000,
      timezone: "UTC",
      config: {},
    });
  }

  function openWithSessions(...ids: string[]): {
    handle: DatabaseHandle;
    repo: CallSummaryRepository;
  } {
    const handle = openHandle();
    for (const id of ids) {
      addSession(handle, id);
    }
    return { handle, repo: new CallSummaryRepository(handle.db) };
  }

  it("stores an ok record with 2 orders and follow_up null, and gives it back", () => {
    const { handle, repo } = openWithSessions(SESSION_ID);
    expect(repo.insert(OK_RECORD)).toBe(true);
    expect(repo.get(SESSION_ID)).toEqual(OK_RECORD);

    const row = handle.client
      .prepare("SELECT orders_json, reason FROM call_summaries WHERE session_id = ?")
      .get(SESSION_ID) as { orders_json: string; reason: string | null };
    expect(row.orders_json).toBe(
      JSON.stringify([
        { order_id: "A-100", status: "delivered" },
        { order_id: "B-200", status: null },
      ]),
    );
    expect(row.reason).toBeNull();
  });

  it("stores an ok record with orders [] and a follow_up string", () => {
    const { repo } = openWithSessions(SESSION_ID);
    const record: CallSummaryRecord = {
      ...OK_RECORD,
      fields: {
        intent: "Ask about the return policy",
        orders: [],
        result: "The agent explained the return policy.",
        follow_up: "Call again after the parcel arrives.",
      },
    };
    expect(repo.insert(record)).toBe(true);
    expect(repo.get(SESSION_ID)).toEqual(record);
  });

  it("stores a failed record and a skipped record with null fields and the reason", () => {
    const { handle, repo } = openWithSessions(SESSION_ID, OTHER_SESSION_ID);
    const failed: CallSummaryRecord = {
      sessionId: SESSION_ID,
      status: "failed",
      fields: null,
      reason: "invalid_reply",
      model: "fake-model",
      promptVersion: "summary-v1",
      createdAt: 10,
    };
    const skipped: CallSummaryRecord = {
      sessionId: OTHER_SESSION_ID,
      status: "skipped",
      fields: null,
      reason: "no_user_turn",
      model: "fake-model",
      promptVersion: "summary-v1",
      createdAt: 11,
    };
    expect(repo.insert(failed)).toBe(true);
    expect(repo.insert(skipped)).toBe(true);
    expect(repo.get(SESSION_ID)).toEqual(failed);
    expect(repo.get(OTHER_SESSION_ID)).toEqual(skipped);

    const rows = handle.client
      .prepare(
        "SELECT session_id, intent, orders_json, result, follow_up, reason FROM call_summaries ORDER BY created_at",
      )
      .all();
    expect(rows).toEqual([
      {
        session_id: SESSION_ID,
        intent: null,
        orders_json: null,
        result: null,
        follow_up: null,
        reason: "invalid_reply",
      },
      {
        session_id: OTHER_SESSION_ID,
        intent: null,
        orders_json: null,
        result: null,
        follow_up: null,
        reason: "no_user_turn",
      },
    ]);
  });

  it("gives false for a second insert of the same session and keeps the first record", () => {
    const { repo } = openWithSessions(SESSION_ID);
    expect(repo.insert(OK_RECORD)).toBe(true);
    expect(
      repo.insert({
        sessionId: SESSION_ID,
        status: "failed",
        fields: null,
        reason: "shutdown",
        model: "other-model",
        promptVersion: "summary-v2",
        createdAt: 99,
      }),
    ).toBe(false);
    expect(repo.get(SESSION_ID)).toEqual(OK_RECORD);
  });

  it("throws on insert for a session that is not in sessions, and get gives null for an unknown session", () => {
    const { repo } = openWithSessions();
    expect(() => repo.insert({ ...OK_RECORD, sessionId: MISSING_SESSION_ID })).toThrow();
    expect(repo.get(MISSING_SESSION_ID)).toBeNull();
  });

  it("keeps the record in a database file after a close and a new open", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-call-summaries-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "summary.db");

    const first = openHandle(dbPath);
    addSession(first, SESSION_ID);
    expect(new CallSummaryRepository(first.db).insert(OK_RECORD)).toBe(true);
    first.close();

    const second = openHandle(dbPath);
    expect(new CallSummaryRepository(second.db).get(SESSION_ID)).toEqual(OK_RECORD);
  });

  it("removes the summary when its session is deleted (ON DELETE CASCADE)", () => {
    const { handle, repo } = openWithSessions(SESSION_ID);
    expect(repo.insert(OK_RECORD)).toBe(true);
    handle.client.prepare("DELETE FROM sessions WHERE id = ?").run(SESSION_ID);
    expect(repo.get(SESSION_ID)).toBeNull();
  });

  it("throws on get for a row that breaks the rules of its status", () => {
    const { handle, repo } = openWithSessions(SESSION_ID, OTHER_SESSION_ID);
    const insertRaw = handle.client.prepare(
      "INSERT INTO call_summaries (session_id, status, model, prompt_version, reason, created_at) VALUES (?, ?, 'm', 'summary-v1', ?, 1)",
    );
    insertRaw.run(SESSION_ID, "ok", null);
    insertRaw.run(OTHER_SESSION_ID, "failed", "not_a_reason");
    expect(() => repo.get(SESSION_ID)).toThrow(/status ok and no fields/);
    expect(() => repo.get(OTHER_SESSION_ID)).toThrow(/no valid reason/);
  });
});
