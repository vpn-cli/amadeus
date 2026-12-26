import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GetSessionResponseSchema } from "@amadeus/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StoredTurnMetrics } from "../runtime/turn-store.js";
import { DEFAULT_MIGRATIONS_FOLDER, openDatabase, type DatabaseHandle } from "./client.js";
import { TurnRepository } from "./repo.js";

const SESSION_ID = "efefefef-0000-4000-8000-000000000026";
const NEW_COLUMNS = ["first_sentence_start_ms", "tool_start_ms"] as const;

function metricsOf(
  turnId: number,
  firstSentenceStartMs: number | null,
  toolStartMs: number | null,
): StoredTurnMetrics {
  return {
    turn_id: turnId,
    t0_seq: 40 + turnId,
    vad_end_ms: 576,
    stt_final_ms: 80,
    llm_first_token_ms: 120,
    first_sentence_ms: 4.5,
    tool_ms: toolStartMs === null ? null : 100,
    ack_audio_ms: null,
    tts_first_audio_ms: 102,
    total_ms: 1250,
    total_client_ms: null,
    client_latency_source: null,
    detect_to_stop_ms: null,
    llm_provider: "fake:model",
    outcome: "ok",
    interrupted: false,
    first_sentence_start_ms: firstSentenceStartMs,
    tool_start_ms: toolStartMs,
  };
}

interface OffsetRow {
  readonly first_sentence_start_ms: number | null;
  readonly tool_start_ms: number | null;
  readonly tool_ms: number | null;
}

function readOffsets(handle: DatabaseHandle, turnId: number): OffsetRow[] {
  return handle.client
    .prepare(
      "SELECT first_sentence_start_ms, tool_start_ms, tool_ms FROM turn_metrics WHERE session_id = ? AND turn_id = ?",
    )
    .all(SESSION_ID, turnId)
    .map((r) => ({ ...r })) as unknown as OffsetRow[];
}

function columnsOf(handle: DatabaseHandle): string[] {
  return handle.client
    .prepare("PRAGMA table_info(turn_metrics)")
    .all()
    .map((c) => String(c.name));
}

describe("TurnRepository: the 2 start offsets of turn_metrics (wfall-4)", () => {
  const handles: DatabaseHandle[] = [];

  afterEach(() => {
    for (const handle of handles.splice(0)) {
      handle.close();
    }
  });

  function setup(): { readonly handle: DatabaseHandle; readonly repo: TurnRepository } {
    const handle = openDatabase(":memory:");
    handles.push(handle);
    const repo = new TurnRepository(handle.db);
    repo.createSession({
      id: SESSION_ID,
      startedAt: 1_700_000_000_000,
      timezone: "UTC",
      config: { mode: "agent" },
    });
    return { handle, repo };
  }

  it("writes the 2 start offsets of a turn and reads them back from the row", () => {
    const { handle, repo } = setup();
    expect(columnsOf(handle)).toEqual(expect.arrayContaining([...NEW_COLUMNS]));

    repo.flushTurn({ sessionId: SESSION_ID, metrics: metricsOf(1, 876.5, 776.25) });

    const rows = readOffsets(handle, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.first_sentence_start_ms).toBe(876.5);
    expect(rows[0]?.tool_start_ms).toBe(776.25);
    expect(rows[0]?.tool_ms).toBe(100);
  });

  it("a turn with null start offsets stores null in both columns", () => {
    const { handle, repo } = setup();

    repo.flushTurn({ sessionId: SESSION_ID, metrics: metricsOf(2, null, null) });

    const rows = readOffsets(handle, 2);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.first_sentence_start_ms).toBeNull();
    expect(rows[0]?.tool_start_ms).toBeNull();
    expect(rows[0]?.tool_ms).toBeNull();
  });

  it("a second write for the same turn updates the 2 columns", () => {
    const { handle, repo } = setup();

    repo.flushTurn({ sessionId: SESSION_ID, metrics: metricsOf(3, 876.5, 776.25) });
    repo.flushTurn({ sessionId: SESSION_ID, metrics: metricsOf(3, 900.5, null) });
    let rows = readOffsets(handle, 3);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.first_sentence_start_ms).toBe(900.5);
    expect(rows[0]?.tool_start_ms).toBeNull();

    repo.flushTurn({ sessionId: SESSION_ID, metrics: metricsOf(3, null, 12.25) });
    rows = readOffsets(handle, 3);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.first_sentence_start_ms).toBeNull();
    expect(rows[0]?.tool_start_ms).toBe(12.25);
  });

  it("a row from before the migration keeps null in both columns", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "amadeus-start-offsets-"));
    try {
      const oldFolder = path.join(dir, "migrations");
      const names = readdirSync(DEFAULT_MIGRATIONS_FOLDER, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      expect(names.length).toBeGreaterThan(6);
      for (const name of names.slice(0, 6)) {
        cpSync(path.join(DEFAULT_MIGRATIONS_FOLDER, name), path.join(oldFolder, name), {
          recursive: true,
        });
      }

      const file = path.join(dir, "before.db");
      const old = openDatabase(file, { migrationsFolder: oldFolder });
      try {
        const before = columnsOf(old);
        expect(before).toContain("tool_ms");
        for (const column of NEW_COLUMNS) {
          expect(before).not.toContain(column);
        }
        old.client
          .prepare("INSERT INTO sessions (id, started_at, timezone, config_json) VALUES (?, ?, ?, ?)")
          .run(SESSION_ID, 1_700_000_000_000, "UTC", "{}");
        old.client
          .prepare(
            "INSERT INTO turns (session_id, turn_id, role, kind, text, interrupted, heard_estimated, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(SESSION_ID, 4, "user", "reply", "Where is order 1042?", 0, 0, 1_700_000_001_000);
        old.client
          .prepare(
            "INSERT INTO turn_metrics (session_id, turn_id, t0_seq, vad_end_ms, tool_ms, outcome) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(SESSION_ID, 4, 44, 576, 262.5, "ok");
      } finally {
        old.close();
      }

      const handle = openDatabase(file);
      try {
        expect(columnsOf(handle)).toEqual(expect.arrayContaining([...NEW_COLUMNS]));
        const rows = readOffsets(handle, 4);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.first_sentence_start_ms).toBeNull();
        expect(rows[0]?.tool_start_ms).toBeNull();
        expect(rows[0]?.tool_ms).toBe(262.5);

        const session = new TurnRepository(handle.db).getSession(SESSION_ID);
        const item = session?.metrics.find((m) => m.turn_id === 4);
        expect(item?.first_sentence_start_ms).toBeNull();
        expect(item?.tool_start_ms).toBeNull();
        expect(item?.tool_ms).toBe(262.5);
      } finally {
        handle.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("getSession gives the 2 values in the metrics item, and the item parses with GetSessionResponseSchema", () => {
    const { repo } = setup();

    repo.flushTurn({ sessionId: SESSION_ID, metrics: metricsOf(5, 876.5, 776.25) });
    repo.flushTurn({ sessionId: SESSION_ID, metrics: metricsOf(6, 756, null) });
    repo.flushTurn({ sessionId: SESSION_ID, metrics: metricsOf(7, null, null) });

    const session = repo.getSession(SESSION_ID);
    expect(session).not.toBeNull();
    const offsets = (session?.metrics ?? []).map((m) => [
      m.turn_id,
      m.first_sentence_start_ms,
      m.tool_start_ms,
    ]);
    expect(offsets).toEqual([
      [5, 876.5, 776.25],
      [6, 756, null],
      [7, null, null],
    ]);

    const parsed = GetSessionResponseSchema.parse(JSON.parse(JSON.stringify(session)));
    expect(parsed).toEqual(session);
    const item = parsed.metrics.find((m) => m.turn_id === 5);
    expect(item?.first_sentence_start_ms).toBe(876.5);
    expect(item?.tool_start_ms).toBe(776.25);
  });
});
