import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ZERO_USAGE_COUNTERS,
  type TurnUsageRow,
  type UsageCounters,
  type UsageKey,
  type UsageSourceMarks,
} from "../usage/types.js";
import {
  DEFAULT_MIGRATIONS_FOLDER,
  openDatabase,
  type DatabaseHandle,
} from "./client.js";
import { TurnRepository } from "./repo.js";

// Locked verifier test (run 20261224-1535-usage, subtask S2). Do not edit.

const SESSION_ID = "abababab-0000-4000-8000-000000000001";
const STT_KEY: UsageKey = { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" };
const TTS_KEY: UsageKey = { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" };
const LLM_KEY: UsageKey = { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" };

function row(
  key: UsageKey,
  counters: Partial<UsageCounters>,
  marks: UsageSourceMarks = {},
): TurnUsageRow {
  return { ...key, ...ZERO_USAGE_COUNTERS, ...counters, ...marks };
}

interface RawSourceRow {
  readonly turn_id: number;
  readonly stage: string;
  readonly stt_audio_ms: number;
  readonly tts_chars: number;
  readonly stt_source: string;
  readonly tts_source: string;
}

/** The raw rows as plain objects (node:sqlite gives objects with a null prototype). */
function rawRows(handle: DatabaseHandle): RawSourceRow[] {
  return handle.client
    .prepare(
      "SELECT turn_id, stage, stt_audio_ms, tts_chars, stt_source, tts_source FROM turn_usage WHERE session_id = ? ORDER BY turn_id, stage",
    )
    .all(SESSION_ID)
    .map((r) => ({ ...r })) as unknown as RawSourceRow[];
}

function columnNames(handle: DatabaseHandle): string[] {
  return handle.client
    .prepare("PRAGMA table_info(turn_usage)")
    .all()
    .map((c) => String(c.name));
}

describe("turn_usage source columns", () => {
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

  it("has the columns stt_source and tts_source", () => {
    const { handle } = setup();
    expect(columnNames(handle)).toEqual(expect.arrayContaining(["stt_source", "tts_source"]));
  });

  it("flushTurn: a pipeline row has no mark, the adapter mark stays, and the counters add", () => {
    const { handle, repo } = setup();

    repo.flushTurn({ sessionId: SESSION_ID, usage: [row(STT_KEY, { sttAudioMs: 1100 })] });
    const first = repo.getTurnUsage(SESSION_ID);
    expect(first).toStrictEqual([row(STT_KEY, { sttAudioMs: 1100 })]);
    expect(Object.keys(first[0] ?? {})).toHaveLength(10);
    expect(rawRows(handle)).toStrictEqual([
      { turn_id: 1, stage: "stt", stt_audio_ms: 1100, tts_chars: 0, stt_source: "pipeline", tts_source: "pipeline" },
    ]);

    repo.flushTurn({
      sessionId: SESSION_ID,
      usage: [row(STT_KEY, { sttAudioMs: -100 }, { sttSource: "adapter" })],
    });
    expect(repo.getTurnUsage(SESSION_ID)).toStrictEqual([
      row(STT_KEY, { sttAudioMs: 1000 }, { sttSource: "adapter" }),
    ]);

    repo.flushTurn({ sessionId: SESSION_ID, usage: [row(STT_KEY, { sttAudioMs: 5 })] });
    const last = repo.getTurnUsage(SESSION_ID);
    expect(last).toStrictEqual([row(STT_KEY, { sttAudioMs: 1005 }, { sttSource: "adapter" })]);
    expect(last[0]).not.toHaveProperty("ttsSource");
    expect(rawRows(handle)).toStrictEqual([
      { turn_id: 1, stage: "stt", stt_audio_ms: 1005, tts_chars: 0, stt_source: "adapter", tts_source: "pipeline" },
    ]);
  });

  it("endSession: a tts row with the mark reads back with the mark, and an llm row has pipeline in the 2 columns", () => {
    const { handle, repo } = setup();
    repo.endSession({
      sessionId: SESSION_ID,
      endedAt: 1_700_000_005_750,
      endReason: "user_end_call",
      usage: [
        row(TTS_KEY, { ttsChars: 33 }, { ttsSource: "adapter" }),
        row(LLM_KEY, { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      ],
    });

    const rows = repo.getTurnUsage(SESSION_ID);
    expect(rows).toStrictEqual([
      row(LLM_KEY, { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      row(TTS_KEY, { ttsChars: 33 }, { ttsSource: "adapter" }),
    ]);
    expect(Object.keys(rows[0] ?? {})).toHaveLength(10);
    expect(rows[1]).not.toHaveProperty("sttSource");
    expect(rawRows(handle)).toStrictEqual([
      { turn_id: 1, stage: "llm", stt_audio_ms: 0, tts_chars: 0, stt_source: "pipeline", tts_source: "pipeline" },
      { turn_id: 1, stage: "tts", stt_audio_ms: 0, tts_chars: 33, stt_source: "pipeline", tts_source: "adapter" },
    ]);
  });

  it("a tts source becomes adapter on a later write with the mark and never goes back to pipeline", () => {
    const { handle, repo } = setup();
    repo.flushTurn({ sessionId: SESSION_ID, usage: [row(TTS_KEY, { ttsChars: 31 })] });
    expect(rawRows(handle)[0]?.tts_source).toBe("pipeline");

    repo.flushTurn({
      sessionId: SESSION_ID,
      usage: [row(TTS_KEY, { ttsChars: 9 }, { ttsSource: "adapter" })],
    });
    repo.endSession({
      sessionId: SESSION_ID,
      endedAt: 1_700_000_005_750,
      endReason: "user_end_call",
      usage: [row(TTS_KEY, { ttsChars: 1 })],
    });
    expect(repo.getTurnUsage(SESSION_ID)).toStrictEqual([
      row(TTS_KEY, { ttsChars: 41 }, { ttsSource: "adapter" }),
    ]);
    expect(rawRows(handle)).toStrictEqual([
      { turn_id: 1, stage: "tts", stt_audio_ms: 0, tts_chars: 41, stt_source: "pipeline", tts_source: "adapter" },
    ]);
  });

  it("a row from before the migration gets the source pipeline", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "amadeus-usage-source-"));
    try {
      const oldFolder = path.join(dir, "migrations");
      const names = readdirSync(DEFAULT_MIGRATIONS_FOLDER, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      expect(names).toHaveLength(7);
      expect(names[5]).toBe("20261224110000_add_turn_usage_source");
      expect(names[6]).toBe("20261226130000_add_turn_metrics_start_offsets");
      for (const name of names.slice(0, 5)) {
        cpSync(path.join(DEFAULT_MIGRATIONS_FOLDER, name), path.join(oldFolder, name), {
          recursive: true,
        });
      }

      const file = path.join(dir, "old.db");
      const old = openDatabase(file, { migrationsFolder: oldFolder });
      try {
        expect(columnNames(old)).not.toContain("stt_source");
        expect(columnNames(old)).not.toContain("tts_source");
        old.client
          .prepare("INSERT INTO sessions (id, started_at, timezone, config_json) VALUES (?, ?, ?, ?)")
          .run(SESSION_ID, 1_700_000_000_000, "UTC", "{}");
        old.client
          .prepare(
            "INSERT INTO turn_usage (session_id, turn_id, stage, adapter, model, stt_audio_ms) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(SESSION_ID, 1, "stt", "fake-stt", "", 1100);
        old.client
          .prepare(
            "INSERT INTO turn_usage (session_id, turn_id, stage, adapter, model, tts_chars) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(SESSION_ID, 1, "tts", "fake-tts", "", 31);
      } finally {
        old.close();
      }

      const handle = openDatabase(file);
      try {
        expect(rawRows(handle)).toStrictEqual([
          { turn_id: 1, stage: "stt", stt_audio_ms: 1100, tts_chars: 0, stt_source: "pipeline", tts_source: "pipeline" },
          { turn_id: 1, stage: "tts", stt_audio_ms: 0, tts_chars: 31, stt_source: "pipeline", tts_source: "pipeline" },
        ]);
        const rows = new TurnRepository(handle.db).getTurnUsage(SESSION_ID);
        expect(rows).toStrictEqual([
          row(STT_KEY, { sttAudioMs: 1100 }),
          row(TTS_KEY, { ttsChars: 31 }),
        ]);
        for (const r of rows) {
          expect(Object.keys(r)).toHaveLength(10);
        }
      } finally {
        handle.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
