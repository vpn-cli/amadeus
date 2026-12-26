import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GetSessionResponseSchema } from "@amadeus/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadDatabasePath } from "../config.js";
import { openDatabase, type DatabaseHandle } from "./client.js";
import { TurnRepository } from "./repo.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");

describe("TurnRepository and database config", () => {
  const handles: DatabaseHandle[] = [];

  afterEach(() => {
    for (const handle of handles.splice(0)) {
      handle.close();
    }
  });

  function createInMemoryRepo(): {
    readonly handle: DatabaseHandle;
    readonly repo: TurnRepository;
  } {
    const handle = openDatabase(":memory:");
    handles.push(handle);
    return { handle, repo: new TurnRepository(handle.db) };
  }

  it("resolves DATABASE_PATH from repo root with default apps/server/data/amadeus.db", () => {
    expect(loadDatabasePath({})).toBe(
      path.resolve(REPO_ROOT, "apps/server/data/amadeus.db"),
    );
    expect(loadDatabasePath({ DATABASE_PATH: "" })).toBe(
      path.resolve(REPO_ROOT, "apps/server/data/amadeus.db"),
    );
    expect(loadDatabasePath({ DATABASE_PATH: ":memory:" })).toBe(":memory:");
    expect(loadDatabasePath({ DATABASE_PATH: "tmp/test.db" })).toBe(
      path.resolve(REPO_ROOT, "tmp/test.db"),
    );
  });

  it("round-trips sessions, turns, tool_calls, turn_metrics, and errors on in-memory DB", () => {
    const { repo } = createInMemoryRepo();
    const sessionId = "11111111-1111-4111-8111-111111111111";

    expect(repo.getSession(sessionId)).toBeNull();

    repo.createSession({
      id: sessionId,
      startedAt: 1_700_000_000_000,
      timezone: "Asia/Kolkata",
      config: {
        mode: "agent",
        providers: {
          vad: "silero",
          stt: "deepgram",
          llm: { provider: "groq", models: [] },
          tts: { provider: "deepgram", voice: "aura-2-luna-en" },
        },
        prompt_version: "voice-v3",
        tool_schema_version: "tools-v4",
      },
    });

    // Turn 1: user + tool call + agent + metrics + recoverable error
    repo.flushTurn({
      sessionId,
      userTurn: {
        turnId: 1,
        text: "Where is order 1042?",
        createdAt: 1_700_000_001_000,
      },
      agentTurn: {
        turnId: 1,
        text: "Your order 1042 has shipped.",
        spokenText: "Your order 1 0 4 2 has shipped.",
        playedMs: 1200,
        interrupted: false,
        heardEstimated: false,
        createdAt: 1_700_000_002_000,
      },
      toolCalls: [
        {
          turnId: 1,
          name: "get_order_status",
          argsJson: '{"order_id":"1042"}',
          resultJson: '{"status":"shipped"}',
          ok: true,
          durationMs: 12.5,
          createdAt: 1_700_000_001_500,
        },
      ],
      metrics: {
        turn_id: 1,
        t0_seq: 42,
        vad_end_ms: 576,
        stt_final_ms: 80,
        llm_first_token_ms: 190,
        first_sentence_ms: 25,
        tool_ms: 195,
        first_sentence_start_ms: null,
        tool_start_ms: null,
        ack_audio_ms: 600,
        tts_first_audio_ms: 105,
        total_ms: 1230,
        total_client_ms: null,
        client_latency_source: null,
        detect_to_stop_ms: 14.7,
        llm_provider: "groq",
        outcome: "ok",
        interrupted: false,
      },
      errors: [
        {
          turnId: 1,
          stage: "llm",
          code: "rate_limit",
          message: "429 failover",
          recoverable: true,
          at: 1_700_000_001_200,
        },
      ],
    });

    // THINKING continuation update merges user turn in place without creating a duplicate row
    repo.flushTurn({
      sessionId,
      userTurn: {
        turnId: 1,
        text: "Where is order 1042 please?",
        createdAt: 1_700_000_001_100,
      },
    });

    // Clip turn + session-level error + endSession
    repo.flushClipTurn(
      sessionId,
      {
        turnId: 2,
        text: "Goodbye.",
        createdAt: 1_700_000_005_000,
      },
      [
        {
          turnId: null,
          stage: "protocol",
          code: "mic_stall",
          message: "Gap > 500 ms",
          recoverable: true,
          at: 1_700_000_004_000,
        },
      ],
    );

    repo.endSession({
      sessionId,
      endedAt: 1_700_000_006_000,
      endReason: "user_end_call",
    });

    const loaded = repo.getSession(sessionId);
    expect(loaded).not.toBeNull();
    expect(GetSessionResponseSchema.safeParse(loaded).success).toBe(true);

    expect(loaded!.session).toEqual({
      id: sessionId,
      started_at: 1_700_000_000_000,
      ended_at: 1_700_000_006_000,
      end_reason: "user_end_call",
      timezone: "Asia/Kolkata",
      config: {
        mode: "agent",
        providers: {
          vad: "silero",
          stt: "deepgram",
          llm: { provider: "groq", models: [] },
          tts: { provider: "deepgram", voice: "aura-2-luna-en" },
        },
        prompt_version: "voice-v3",
        tool_schema_version: "tools-v4",
      },
    });

    expect(loaded!.transcript).toEqual([
      {
        turn_id: 1,
        role: "user",
        kind: "reply",
        text: "Where is order 1042 please?",
        spoken_text: null,
        played_ms: null,
        interrupted: false,
        heard_estimated: false,
        tool_calls: [],
        created_at: 1_700_000_001_100,
      },
      {
        turn_id: 1,
        role: "agent",
        kind: "reply",
        text: "Your order 1042 has shipped.",
        spoken_text: "Your order 1 0 4 2 has shipped.",
        played_ms: 1200,
        interrupted: false,
        heard_estimated: false,
        tool_calls: [
          {
            name: "get_order_status",
            args: { order_id: "1042" },
            result: { status: "shipped" },
            ok: true,
            duration_ms: 12.5,
          },
        ],
        created_at: 1_700_000_002_000,
      },
      {
        turn_id: 2,
        role: "agent",
        kind: "clip",
        text: "Goodbye.",
        spoken_text: null,
        played_ms: null,
        interrupted: false,
        heard_estimated: false,
        tool_calls: [],
        created_at: 1_700_000_005_000,
      },
    ]);

    expect(loaded!.metrics).toEqual([
      {
        turn_id: 1,
        t0_seq: 42,
        vad_end_ms: 576,
        stt_final_ms: 80,
        llm_first_token_ms: 190,
        first_sentence_ms: 25,
        tool_ms: 195,
        first_sentence_start_ms: null,
        tool_start_ms: null,
        ack_audio_ms: 600,
        tts_first_audio_ms: 105,
        total_ms: 1230,
        total_client_ms: null,
        client_latency_source: null,
        detect_to_stop_ms: 14.7,
        llm_provider: "groq",
        outcome: "ok",
      },
    ]);

    expect(loaded!.errors).toEqual([
      {
        turn_id: 1,
        stage: "llm",
        code: "rate_limit",
        message: "429 failover",
        recoverable: true,
        at: 1_700_000_001_200,
      },
      {
        turn_id: null,
        stage: "protocol",
        code: "mic_stall",
        message: "Gap > 500 ms",
        recoverable: true,
        at: 1_700_000_004_000,
      },
    ]);
  });

  it("flushes open aborted turns and attaches tool calls to user turn when endSession closes mid-turn", () => {
    const { repo } = createInMemoryRepo();
    const sessionId = "22222222-2222-4222-8222-222222222222";

    repo.createSession({
      id: sessionId,
      startedAt: 1000,
      timezone: "UTC",
      config: { mode: "agent" },
    });

    repo.endSession({
      sessionId,
      endedAt: 2500,
      endReason: "ws_drop",
      openTurns: [
        {
          sessionId,
          userTurn: {
            turnId: 1,
            text: "What time is it?",
            createdAt: 1200,
          },
          toolCalls: [
            {
              turnId: 1,
              name: "get_order_status",
              argsJson: '{"order_id":"1042"}',
              resultJson: '{"status":"shipped"}',
              ok: true,
              durationMs: 2,
              createdAt: 1300,
            },
          ],
          metrics: {
            turn_id: 1,
            t0_seq: 10,
            vad_end_ms: 576,
            stt_final_ms: 70,
            llm_first_token_ms: null,
            first_sentence_ms: null,
            tool_ms: null,
            first_sentence_start_ms: null,
            tool_start_ms: null,
            ack_audio_ms: null,
            tts_first_audio_ms: null,
            total_ms: null,
            total_client_ms: null,
            client_latency_source: null,
            detect_to_stop_ms: null,
            llm_provider: null,
            outcome: "aborted",
            interrupted: false,
          },
        },
      ],
    });

    const loaded = repo.getSession(sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.session.ended_at).toBe(2500);
    expect(loaded!.session.end_reason).toBe("ws_drop");
    expect(loaded!.transcript).toHaveLength(1);
    expect(loaded!.transcript[0]!.tool_calls).toHaveLength(1);
    expect(loaded!.metrics).toHaveLength(1);
    expect(loaded!.metrics[0]!.outcome).toBe("aborted");
  });

  it("opens a file-backed WAL database, flushes standalone errors, and persists endSession errors", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "amadeus-db-test-"));
    try {
      const dbFile = path.join(tmpDir, "nested", "test.db");
      const handle = openDatabase(dbFile);
      handles.push(handle);
      const repo = new TurnRepository(handle.db);
      const sessionId = "66666666-6666-4666-8666-666666666666";

      repo.createSession({
        id: sessionId,
        startedAt: 1000,
        timezone: "UTC",
        config: { mode: "agent" },
      });

      // Empty flushErrors is a no-op; non-empty inserts rows.
      repo.flushErrors(sessionId, []);
      repo.flushErrors(sessionId, [
        {
          turnId: null,
          stage: "stt",
          code: "stt_drop",
          message: "socket dropped",
          recoverable: true,
          at: 1100,
        },
      ]);

      repo.endSession({
        sessionId,
        endedAt: 2000,
        endReason: "internal_error",
        errors: [
          {
            turnId: null,
            stage: "session",
            code: "internal_error",
            message: "fatal end",
            recoverable: false,
            at: 1900,
          },
        ],
      });

      const loaded = repo.getSession(sessionId)!;
      expect(loaded.errors).toHaveLength(2);
      expect(loaded.errors[0]!.code).toBe("stt_drop");
      expect(loaded.errors[1]!.code).toBe("internal_error");

      // Idempotent close
      handle.close();
      handle.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
