import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionToken } from "../abuse/session-token.js";
import { buildApp, type BuildAppOptions } from "../app.js";
import { openDatabase } from "../db/client.js";
import { TurnRepository } from "../db/repo.js";
import { VirtualClock } from "../runtime/clock.js";
import { parsePriceTable, type PriceTable } from "./price-table.js";
import { ZERO_USAGE_COUNTERS, type TurnUsageRow } from "./types.js";

/** The environment variables that a test of this file changes. afterEach restores them. */
const ENV_NAMES = [
  "SESSION_TOKEN_SECRET",
  "SESSION_CONNECT_TTL_MS",
  "SESSION_DATA_TTL_MS",
  "CALL_SUMMARY",
  "CALL_RECORD",
  "CALL_RECORD_DIR",
  "DATA_RETENTION_DAYS",
  "VOICE_ADAPTERS",
  "LLM_PROVIDER",
] as const;

const SECRET = "cost-route-test-secret-of-the-session-token-0123456789";
const START_WALL_MS = 1_700_000_000_000;
const CONNECT_TTL_MS = 60_000;
const DATA_TTL_MS = 86_400_000;
const STARTED_AT = 2_000_000;
const KNOWN_DURATION_MS = 5_750;
const EMPTY_DURATION_MS = 5_000;

const BAD_ID_BODY = { error: "bad_request", message: "Malformed session id" };
const INVALID_TOKEN_BODY = {
  error: "invalid_session_token",
  message: "The session token is absent or not valid.",
};
const NOT_FOUND_BODY = { error: "not_found", message: "Session not found" };
const COST_UNAVAILABLE = {
  error: "cost_unavailable",
  message: "The price table is not available",
};

const BODY_KEYS = ["session_id", "currency", "total_usd", "usd_per_minute", "call_duration_ms", "lines"];
const LINE_KEYS = [
  "stage",
  "adapter",
  "model",
  "cost_usd",
  "unknown_reason",
  "stt_audio_ms",
  "llm_prompt_tokens",
  "llm_completion_tokens",
  "llm_requests",
  "llm_requests_without_usage",
  "tts_chars",
];

/** A test price table for the 3 fake adapters. The prices are test values, not real prices. */
function tableInput(factor: number) {
  return {
    version: 1,
    currency: "USD",
    entries: [
      {
        stage: "stt",
        provider: "test",
        model: "test-stt",
        adapter: "fake-stt",
        unit: "usd_per_audio_minute",
        price: 0.006 * factor,
        sourceUrl: "https://example.test/prices",
        checkedOn: "2026-12-28",
      },
      {
        stage: "llm",
        provider: "test",
        model: "fake-qwen",
        adapter: "fake-llm",
        unit: "usd_per_million_tokens",
        inputPrice: 1 * factor,
        outputPrice: 2 * factor,
        sourceUrl: "https://example.test/prices",
        checkedOn: "2026-12-28",
      },
      {
        stage: "tts",
        provider: "test",
        model: "test-tts",
        adapter: "fake-tts",
        unit: "usd_per_thousand_characters",
        price: 0.03 * factor,
        sourceUrl: "https://example.test/prices",
        checkedOn: "2026-12-28",
      },
    ],
  };
}

const TEST_TABLE: PriceTable = parsePriceTable(tableInput(1));

function usageRow(
  turnId: number,
  stage: TurnUsageRow["stage"],
  adapter: string,
  model: string,
  counters: Partial<TurnUsageRow>,
): TurnUsageRow {
  return { turnId, stage, adapter, model, ...ZERO_USAGE_COUNTERS, ...counters };
}

/**
 * The usage of the known call: 2400 ms of STT audio, 65 prompt and 32 completion tokens
 * in 2 requests (one with turn ID 0, the summary request), and 62 TTS characters.
 */
const TURN_ROWS: readonly TurnUsageRow[] = [
  usageRow(1, "stt", "fake-stt", "", { sttAudioMs: 1_000 }),
  usageRow(1, "llm", "fake-llm", "fake-qwen", { llmPromptTokens: 40, llmCompletionTokens: 20, llmRequests: 1 }),
  usageRow(1, "tts", "fake-tts", "", { ttsChars: 40 }),
];
const END_ROWS: readonly TurnUsageRow[] = [
  usageRow(2, "stt", "fake-stt", "", { sttAudioMs: 1_400 }),
  usageRow(2, "tts", "fake-tts", "", { ttsChars: 22 }),
  usageRow(0, "llm", "fake-llm", "fake-qwen", { llmPromptTokens: 25, llmCompletionTokens: 12, llmRequests: 1 }),
];

/**
 * The 200 body of the known call with TEST_TABLE times factor. Hand values:
 * STT 2400 ms at 0.006 USD for each minute = 0.00024; LLM 65 and 32 tokens at 1 and 2 USD
 * for each million = 0.000129; TTS 62 characters at 0.03 USD for each 1000 = 0.00186.
 * Total 0.002229 USD in 5750 ms = 0.02325913043478261 USD for each minute.
 */
function knownBody(sessionId: string, factor = 1) {
  return {
    session_id: sessionId,
    currency: "USD",
    total_usd: expect.closeTo(0.002229 * factor, 9),
    usd_per_minute: expect.closeTo(0.02325913043478261 * factor, 9),
    call_duration_ms: KNOWN_DURATION_MS,
    lines: [
      {
        stage: "stt",
        adapter: "fake-stt",
        model: "",
        cost_usd: expect.closeTo(0.00024 * factor, 9),
        unknown_reason: null,
        stt_audio_ms: 2_400,
        llm_prompt_tokens: 0,
        llm_completion_tokens: 0,
        llm_requests: 0,
        llm_requests_without_usage: 0,
        tts_chars: 0,
      },
      {
        stage: "llm",
        adapter: "fake-llm",
        model: "fake-qwen",
        cost_usd: expect.closeTo(0.000129 * factor, 9),
        unknown_reason: null,
        stt_audio_ms: 0,
        llm_prompt_tokens: 65,
        llm_completion_tokens: 32,
        llm_requests: 2,
        llm_requests_without_usage: 0,
        tts_chars: 0,
      },
      {
        stage: "tts",
        adapter: "fake-tts",
        model: "",
        cost_usd: expect.closeTo(0.00186 * factor, 9),
        unknown_reason: null,
        stt_audio_ms: 0,
        llm_prompt_tokens: 0,
        llm_completion_tokens: 0,
        llm_requests: 0,
        llm_requests_without_usage: 0,
        tts_chars: 62,
      },
    ],
  };
}

interface LogLine {
  readonly level?: number;
  readonly msg?: string;
  readonly path?: unknown;
  readonly reason?: unknown;
}

interface Seeded {
  readonly databasePath: string;
  /** An ended call with usage rows of stt, llm and tts. */
  readonly known: string;
  /** An ended call of 5000 ms with no usage row. */
  readonly noUsage: string;
  /** A call with no end time and no usage row. */
  readonly notEnded: string;
}

describe("GET /sessions/:id/cost", () => {
  const apps: FastifyInstance[] = [];
  const tempDirs: string[] = [];
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      savedEnv.set(name, process.env[name]);
      delete process.env[name];
    }
  });

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      await app.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const [name, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    savedEnv.clear();
  });

  function tempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-cost-route-"));
    tempDirs.push(dir);
    return dir;
  }

  /** Writes 3 calls to a temp SQLite file before the app starts. */
  function seed(): Seeded {
    const databasePath = path.join(tempDir(), "calls.db");
    const known = randomUUID();
    const noUsage = randomUUID();
    const notEnded = randomUUID();
    const handle = openDatabase(databasePath);
    try {
      const repo = new TurnRepository(handle.db);
      repo.createSession({ id: known, startedAt: STARTED_AT, timezone: "UTC", config: { mode: "agent" } });
      repo.flushTurn({ sessionId: known, usage: TURN_ROWS });
      repo.endSession({
        sessionId: known,
        endedAt: STARTED_AT + KNOWN_DURATION_MS,
        endReason: "user_end_call",
        usage: END_ROWS,
      });
      repo.createSession({ id: noUsage, startedAt: STARTED_AT, timezone: "UTC", config: { mode: "agent" } });
      repo.endSession({
        sessionId: noUsage,
        endedAt: STARTED_AT + EMPTY_DURATION_MS,
        endReason: "user_end_call",
      });
      repo.createSession({ id: notEnded, startedAt: STARTED_AT, timezone: "UTC", config: { mode: "agent" } });
    } finally {
      handle.close();
    }
    return { databasePath, known, noUsage, notEnded };
  }

  /** A logger that writes each JSON line to an array. */
  function captureLog(): { readonly lines: () => LogLine[]; readonly logger: BuildAppOptions["logger"] } {
    const raw: string[] = [];
    return {
      lines: () => raw.map((line) => JSON.parse(line) as LogLine),
      logger: { level: "info", stream: { write: (line: string) => void raw.push(line) } },
    };
  }

  async function startApp(options: BuildAppOptions): Promise<FastifyInstance> {
    const app = await buildApp({
      logger: false,
      voiceMode: "agent",
      summary: { enabled: false },
      callRecord: { enabled: false, dir: path.join(tempDir(), "records") },
      ...options,
    });
    apps.push(app);
    return app;
  }

  /** The token options of an app with a secret. The clock stays at START_WALL_MS. */
  function tokenOptions(): Pick<BuildAppOptions, "sessionToken" | "config" | "clock"> {
    return {
      sessionToken: { secret: SECRET },
      config: { sessionConnectTtlMs: CONNECT_TTL_MS, sessionDataTtlMs: DATA_TTL_MS },
      clock: new VirtualClock(0, START_WALL_MS),
    };
  }

  function validToken(sessionId: string): string {
    return encodeURIComponent(
      createSessionToken({ secret: SECRET, sessionId, expiresAtMs: START_WALL_MS + CONNECT_TTL_MS }),
    );
  }

  async function get(app: FastifyInstance, url: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await app.inject({ method: "GET", url });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  }

  function priceTableErrors(lines: readonly LogLine[]): LogLine[] {
    return lines.filter((line) => line.msg === "price_table_unavailable");
  }

  it("gives 400 for a malformed ID, with no secret and with a secret", async () => {
    const { databasePath } = seed();
    const open = await startApp({ databasePath, priceTable: TEST_TABLE });
    const guarded = await startApp({ databasePath, priceTable: TEST_TABLE, ...tokenOptions() });
    for (const app of [open, guarded]) {
      for (const url of ["/sessions/not-a-uuid/cost", "/sessions/not-a-uuid/cost?token=x"]) {
        const res = await get(app, url);
        expect(res.status).toBe(400);
        expect(res.body).toEqual(BAD_ID_BODY);
      }
    }
  });

  it("gives 401 with a secret for no token and a wrong token, for a stored and an unknown ID, and 200 for a valid token", async () => {
    const { databasePath, known } = seed();
    const app = await startApp({ databasePath, priceTable: TEST_TABLE, ...tokenOptions() });
    for (const id of [known, randomUUID()]) {
      for (const url of [`/sessions/${id}/cost`, `/sessions/${id}/cost?token=wrong`]) {
        const res = await get(app, url);
        expect(res.status).toBe(401);
        expect(res.body).toEqual(INVALID_TOKEN_BODY);
      }
    }
    // A valid token of a different session is also refused.
    const other = await get(app, `/sessions/${known}/cost?token=${validToken(randomUUID())}`);
    expect(other.status).toBe(401);
    expect(other.body).toEqual(INVALID_TOKEN_BODY);

    const ok = await get(app, `/sessions/${known}/cost?token=${validToken(known)}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual(knownBody(known));
  });

  it("gives 404 for an unknown session", async () => {
    const { databasePath } = seed();
    const app = await startApp({ databasePath, priceTable: TEST_TABLE });
    const res = await get(app, `/sessions/${randomUUID()}/cost`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND_BODY);
  });

  it("gives the full body of a call with known prices, with exactly the keys of the body and of each line", async () => {
    const { databasePath, known } = seed();
    const app = await startApp({ databasePath, priceTable: TEST_TABLE });
    const res = await get(app, `/sessions/${known}/cost`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(knownBody(known));
    expect(Object.keys(res.body)).toEqual(BODY_KEYS);
    const lines = res.body.lines as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(Object.keys(line)).toEqual(LINE_KEYS);
    }
  });

  it("gives total_usd null and no_price_entry on each line with the default price table file", async () => {
    const { databasePath, known } = seed();
    const app = await startApp({ databasePath });
    const res = await get(app, `/sessions/${known}/cost`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      session_id: known,
      currency: "USD",
      total_usd: null,
      usd_per_minute: null,
      call_duration_ms: KNOWN_DURATION_MS,
      lines: [
        {
          stage: "stt",
          adapter: "fake-stt",
          model: "",
          cost_usd: null,
          unknown_reason: "no_price_entry",
          stt_audio_ms: 2_400,
          llm_prompt_tokens: 0,
          llm_completion_tokens: 0,
          llm_requests: 0,
          llm_requests_without_usage: 0,
          tts_chars: 0,
        },
        {
          stage: "llm",
          adapter: "fake-llm",
          model: "fake-qwen",
          cost_usd: null,
          unknown_reason: "no_price_entry",
          stt_audio_ms: 0,
          llm_prompt_tokens: 65,
          llm_completion_tokens: 32,
          llm_requests: 2,
          llm_requests_without_usage: 0,
          tts_chars: 0,
        },
        {
          stage: "tts",
          adapter: "fake-tts",
          model: "",
          cost_usd: null,
          unknown_reason: "no_price_entry",
          stt_audio_ms: 0,
          llm_prompt_tokens: 0,
          llm_completion_tokens: 0,
          llm_requests: 0,
          llm_requests_without_usage: 0,
          tts_chars: 62,
        },
      ],
    });
  });

  it("gives lines [] and total_usd 0 for a call with no usage row", async () => {
    const { databasePath, noUsage, notEnded } = seed();
    const app = await startApp({ databasePath, priceTable: TEST_TABLE });

    const ended = await get(app, `/sessions/${noUsage}/cost`);
    expect(ended.status).toBe(200);
    expect(ended.body).toEqual({
      session_id: noUsage,
      currency: "USD",
      total_usd: 0,
      usd_per_minute: 0,
      call_duration_ms: 5_000,
      lines: [],
    });

    const open = await get(app, `/sessions/${notEnded}/cost`);
    expect(open.status).toBe(200);
    expect(open.body).toEqual({
      session_id: notEnded,
      currency: "USD",
      total_usd: 0,
      usd_per_minute: null,
      call_duration_ms: null,
      lines: [],
    });
  });

  it.each([
    ["a missing file", null],
    ["a file that is not valid JSON", "{ this is not json"],
  ] as const)(
    "starts with priceTablePath to %s, logs 1 error line and gives 503 at the cost route only",
    async (_label, content) => {
      const { databasePath, known } = seed();
      const file = path.join(tempDir(), "prices.json");
      if (content !== null) {
        writeFileSync(file, content);
      }
      const log = captureLog();
      const app = await startApp({ databasePath, logger: log.logger, priceTablePath: file, ...tokenOptions() });

      const errors = log.lines().filter((line) => line.level === 50);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.msg).toBe("price_table_unavailable");
      expect(errors[0]?.path).toBe(file);
      expect(typeof errors[0]?.reason).toBe("string");

      const down = await get(app, `/sessions/${known}/cost?token=${validToken(known)}`);
      expect(down.status).toBe(503);
      expect(down.body).toEqual(COST_UNAVAILABLE);

      const session = await get(app, `/sessions/${known}?token=${validToken(known)}`);
      expect(session.status).toBe(200);
      expect((session.body.session as { id?: unknown } | undefined)?.id).toBe(known);

      const badId = await get(app, "/sessions/not-a-uuid/cost");
      expect(badId.status).toBe(400);
      expect(badId.body).toEqual(BAD_ID_BODY);

      const noToken = await get(app, `/sessions/${known}/cost`);
      expect(noToken.status).toBe(401);
      expect(noToken.body).toEqual(INVALID_TOKEN_BODY);

      // The requests add no error line.
      expect(log.lines().filter((line) => line.level === 50)).toHaveLength(1);
    },
  );

  it("reads the price table file one time at the start", async () => {
    const { databasePath, known } = seed();
    const file = path.join(tempDir(), "prices.json");
    writeFileSync(file, JSON.stringify(tableInput(1)));
    const app = await startApp({ databasePath, priceTablePath: file });
    const first = await get(app, `/sessions/${known}/cost`);
    expect(first.status).toBe(200);
    expect(first.body).toEqual(knownBody(known));

    writeFileSync(file, JSON.stringify(tableInput(10)));
    const second = await get(app, `/sessions/${known}/cost`);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(knownBody(known));

    // A new app reads the new prices.
    const later = await startApp({ databasePath, priceTablePath: file });
    expect((await get(later, `/sessions/${known}/cost`)).body).toEqual(knownBody(known, 10));
  });

  it("uses the option priceTable and reads no file, also with a missing priceTablePath", async () => {
    const { databasePath, known } = seed();
    const log = captureLog();
    const app = await startApp({
      databasePath,
      logger: log.logger,
      priceTable: TEST_TABLE,
      priceTablePath: path.join(tempDir(), "missing-prices.json"),
    });
    const res = await get(app, `/sessions/${known}/cost`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(knownBody(known));
    expect(priceTableErrors(log.lines())).toHaveLength(0);
    expect(log.lines().filter((line) => (line.level ?? 0) >= 50)).toHaveLength(0);
  });
});
