import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CallSummaryRecord } from "../summary/types.js";
import { openDatabase, type DatabaseHandle } from "./client.js";
import { TurnRepository } from "./repo.js";
import { CallSummaryRepository } from "./summary-repo.js";

const SESSION_A = "11111111-1111-4111-8111-111111111111";
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const UNKNOWN = "99999999-9999-4999-8999-999999999999";

const OK_TWO_ORDERS: CallSummaryRecord = {
  sessionId: SESSION_A,
  status: "ok",
  fields: {
    intent: "Check two orders",
    orders: [
      { order_id: "1042", status: "shipped" },
      { order_id: "7", status: null },
    ],
    result: "The agent gave the status of 1042.",
    follow_up: null,
  },
  reason: null,
  model: "openai/gpt-oss-20b",
  promptVersion: "summary-v1",
  createdAt: 1_700_000_000_123,
};

describe("verify S2: CallSummaryRepository", () => {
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

  function open(dbPath = ":memory:"): { handle: DatabaseHandle; repo: CallSummaryRepository } {
    const handle = openDatabase(dbPath);
    handles.push(handle);
    return { handle, repo: new CallSummaryRepository(handle.db) };
  }

  function addSession(handle: DatabaseHandle, id: string): void {
    new TurnRepository(handle.db).createSession({
      id,
      startedAt: 1_700_000_000_000,
      timezone: "UTC",
      config: {},
    });
  }

  function rawRow(handle: DatabaseHandle, id: string): Record<string, unknown> | undefined {
    return handle.client
      .prepare("SELECT * FROM call_summaries WHERE session_id = ?")
      .get(id) as Record<string, unknown> | undefined;
  }

  it("an ok record with 2 orders (one status null) and follow_up null: insert gives true, get gives the same record", () => {
    const { handle, repo } = open();
    addSession(handle, SESSION_A);
    expect(repo.insert(OK_TWO_ORDERS)).toBe(true);
    expect(repo.get(SESSION_A)).toEqual(OK_TWO_ORDERS);
    const row = rawRow(handle, SESSION_A);
    expect(row).toMatchObject({
      session_id: SESSION_A,
      status: "ok",
      intent: "Check two orders",
      orders_json: JSON.stringify(OK_TWO_ORDERS.fields?.orders),
      result: "The agent gave the status of 1042.",
      follow_up: null,
      model: "openai/gpt-oss-20b",
      prompt_version: "summary-v1",
      reason: null,
      created_at: 1_700_000_000_123,
    });
  });

  it("an ok record with orders [] and a follow_up string gives the same record", () => {
    const { handle, repo } = open();
    addSession(handle, SESSION_A);
    const record: CallSummaryRecord = {
      ...OK_TWO_ORDERS,
      fields: {
        intent: "Ask about opening hours",
        orders: [],
        result: "The agent gave the hours.",
        follow_up: "Send the hours by email.",
      },
    };
    expect(repo.insert(record)).toBe(true);
    expect(repo.get(SESSION_A)).toEqual(record);
  });

  it("a failed record (invalid_reply) and a skipped record (no_user_turn) give the same record, with fields null", () => {
    const { handle, repo } = open();
    addSession(handle, SESSION_A);
    addSession(handle, SESSION_B);
    const failed: CallSummaryRecord = {
      sessionId: SESSION_A,
      status: "failed",
      fields: null,
      reason: "invalid_reply",
      model: "fake-summary",
      promptVersion: "summary-v1",
      createdAt: 5,
    };
    const skipped: CallSummaryRecord = {
      sessionId: SESSION_B,
      status: "skipped",
      fields: null,
      reason: "no_user_turn",
      model: "fake-summary",
      promptVersion: "summary-v1",
      createdAt: 6,
    };
    expect(repo.insert(failed)).toBe(true);
    expect(repo.insert(skipped)).toBe(true);
    expect(repo.get(SESSION_A)).toEqual(failed);
    expect(repo.get(SESSION_B)).toEqual(skipped);
    for (const id of [SESSION_A, SESSION_B]) {
      expect(rawRow(handle, id)).toMatchObject({
        intent: null,
        orders_json: null,
        result: null,
        follow_up: null,
      });
    }
    expect(rawRow(handle, SESSION_A)?.reason).toBe("invalid_reply");
    expect(rawRow(handle, SESSION_B)?.reason).toBe("no_user_turn");
  });

  it("a second insert for the same session ID gives false and keeps the first record", () => {
    const { handle, repo } = open();
    addSession(handle, SESSION_A);
    expect(repo.insert(OK_TWO_ORDERS)).toBe(true);
    const second: CallSummaryRecord = {
      sessionId: SESSION_A,
      status: "failed",
      fields: null,
      reason: "timeout",
      model: "other",
      promptVersion: "summary-v1",
      createdAt: 9,
    };
    expect(repo.insert(second)).toBe(false);
    expect(repo.get(SESSION_A)).toEqual(OK_TWO_ORDERS);
    const count = handle.client
      .prepare("SELECT COUNT(*) AS n FROM call_summaries")
      .get() as { n: number };
    expect(Number(count.n)).toBe(1);
  });

  it("insert for a session ID that is not in sessions throws; get for an unknown ID gives null", () => {
    const { repo } = open();
    expect(() => repo.insert({ ...OK_TWO_ORDERS, sessionId: UNKNOWN })).toThrow();
    expect(repo.get(UNKNOWN)).toBeNull();
  });

  it("a record in a temp file is there after the file opens again", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "summary-repo-verify-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "calls.db");
    const first = open(dbPath);
    addSession(first.handle, SESSION_A);
    expect(first.repo.insert(OK_TWO_ORDERS)).toBe(true);
    first.handle.close();
    const second = open(dbPath);
    expect(second.repo.get(SESSION_A)).toEqual(OK_TWO_ORDERS);
  });
});
