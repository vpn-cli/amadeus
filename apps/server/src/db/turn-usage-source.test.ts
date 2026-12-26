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
import { DEFAULT_MIGRATIONS_FOLDER, openDatabase, type DatabaseHandle } from "./client.js";
import { TurnRepository } from "./repo.js";

const SESSION_ID = "cdcdcdcd-0000-4000-8000-000000000002";
const STT_KEY: UsageKey = { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" };
const TTS_KEY: UsageKey = { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" };
const LLM_KEY: UsageKey = { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" };

function usageRow(
  key: UsageKey,
  counters: Partial<UsageCounters>,
  marks: UsageSourceMarks = {},
): TurnUsageRow {
  return { ...key, ...ZERO_USAGE_COUNTERS, ...counters, ...marks };
}

interface RawRow {
  readonly stage: string;
  readonly stt_audio_ms: number;
  readonly tts_chars: number;
  readonly stt_source: string;
  readonly tts_source: string;
}

function readRaw(handle: DatabaseHandle): RawRow[] {
  return handle.client
    .prepare(
      "SELECT stage, stt_audio_ms, tts_chars, stt_source, tts_source FROM turn_usage WHERE session_id = ? ORDER BY stage",
    )
    .all(SESSION_ID)
    .map((r) => ({ ...r })) as unknown as RawRow[];
}

function columnsOf(handle: DatabaseHandle): string[] {
  return handle.client
    .prepare("PRAGMA table_info(turn_usage)")
    .all()
    .map((c) => String(c.name));
}

describe("TurnRepository: source of the STT and TTS usage", () => {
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

  it("an stt key written 3 times with flushTurn keeps the adapter mark and adds the counters", () => {
    const { handle, repo } = setup();

    repo.flushTurn({ sessionId: SESSION_ID, usage: [usageRow(STT_KEY, { sttAudioMs: 1100 })] });
    const afterFirst = repo.getTurnUsage(SESSION_ID);
    expect(afterFirst).toStrictEqual([usageRow(STT_KEY, { sttAudioMs: 1100 })]);
    expect(Object.keys(afterFirst[0] ?? {})).toHaveLength(10);

    repo.flushTurn({
      sessionId: SESSION_ID,
      usage: [usageRow(STT_KEY, { sttAudioMs: -100 }, { sttSource: "adapter" })],
    });
    expect(repo.getTurnUsage(SESSION_ID)).toStrictEqual([
      usageRow(STT_KEY, { sttAudioMs: 1000 }, { sttSource: "adapter" }),
    ]);

    repo.flushTurn({ sessionId: SESSION_ID, usage: [usageRow(STT_KEY, { sttAudioMs: 5 })] });
    expect(repo.getTurnUsage(SESSION_ID)).toStrictEqual([
      usageRow(STT_KEY, { sttAudioMs: 1005 }, { sttSource: "adapter" }),
    ]);

    expect(readRaw(handle)).toStrictEqual([
      { stage: "stt", stt_audio_ms: 1005, tts_chars: 0, stt_source: "adapter", tts_source: "pipeline" },
    ]);
  });

  it("a tts row written with the ttsSource mark reads back with the mark", () => {
    const { handle, repo } = setup();
    repo.flushTurn({
      sessionId: SESSION_ID,
      usage: [usageRow(TTS_KEY, { ttsChars: 33 }, { ttsSource: "adapter" })],
    });
    expect(repo.getTurnUsage(SESSION_ID)).toStrictEqual([
      usageRow(TTS_KEY, { ttsChars: 33 }, { ttsSource: "adapter" }),
    ]);
    expect(readRaw(handle)).toStrictEqual([
      { stage: "tts", stt_audio_ms: 0, tts_chars: 33, stt_source: "pipeline", tts_source: "adapter" },
    ]);
  });

  it("an llm row has pipeline in the 2 columns and no mark", () => {
    const { handle, repo } = setup();
    repo.endSession({
      sessionId: SESSION_ID,
      endedAt: 1_700_000_005_000,
      endReason: "user_end_call",
      usage: [usageRow(LLM_KEY, { llmPromptTokens: 12, llmCompletionTokens: 4, llmRequests: 1 })],
    });
    const rows = repo.getTurnUsage(SESSION_ID);
    expect(rows).toStrictEqual([
      usageRow(LLM_KEY, { llmPromptTokens: 12, llmCompletionTokens: 4, llmRequests: 1 }),
    ]);
    expect(Object.keys(rows[0] ?? {})).toHaveLength(10);
    expect(readRaw(handle)).toStrictEqual([
      { stage: "llm", stt_audio_ms: 0, tts_chars: 0, stt_source: "pipeline", tts_source: "pipeline" },
    ]);
  });

  it("a row from before the migration reads back with the source pipeline", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "amadeus-usage-source-worker-"));
    try {
      const oldFolder = path.join(dir, "migrations");
      const names = readdirSync(DEFAULT_MIGRATIONS_FOLDER, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      for (const name of names.slice(0, 5)) {
        cpSync(path.join(DEFAULT_MIGRATIONS_FOLDER, name), path.join(oldFolder, name), {
          recursive: true,
        });
      }

      const file = path.join(dir, "before.db");
      const old = openDatabase(file, { migrationsFolder: oldFolder });
      try {
        expect(columnsOf(old)).not.toContain("stt_source");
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
        expect(readRaw(handle)).toStrictEqual([
          { stage: "stt", stt_audio_ms: 1100, tts_chars: 0, stt_source: "pipeline", tts_source: "pipeline" },
          { stage: "tts", stt_audio_ms: 0, tts_chars: 31, stt_source: "pipeline", tts_source: "pipeline" },
        ]);
        const rows = new TurnRepository(handle.db).getTurnUsage(SESSION_ID);
        expect(rows).toStrictEqual([
          usageRow(STT_KEY, { sttAudioMs: 1100 }),
          usageRow(TTS_KEY, { ttsChars: 31 }),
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
