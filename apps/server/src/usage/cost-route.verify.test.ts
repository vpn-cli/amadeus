// Locked test of the verifier (run 20261228-1747-inspsum, subtask S1).
// It tests the interfaces of the plan: toCallCostResponse, COST_UNAVAILABLE_BODY, loadPriceTableForApp,
// registerCallCostRoute (the sequence of the checks) and the buildApp options priceTable and priceTablePath.
// The worker copies this file into the work tree and does not change it. It uses app.inject only (lessons L-9).
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionToken } from "../abuse/session-token.js";
import { buildApp, type BuildAppOptions } from "../app.js";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import { TurnRepository } from "../db/repo.js";
import { computeCallCost } from "./cost.js";
import { COST_UNAVAILABLE_BODY, loadPriceTableForApp, registerCallCostRoute, toCallCostResponse } from "./cost-route.js";
import { DEFAULT_PRICE_TABLE_PATH, loadPriceTable, parsePriceTable, type PriceTable } from "./price-table.js";
import { buildCallCostReport, sumUsageCounters, type CallCostReport } from "./report.js";
import { ZERO_USAGE_COUNTERS, type TurnUsageRow } from "./types.js";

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
const BAD_ID_BODY = { error: "bad_request", message: "Malformed session id" };
const NOT_FOUND_BODY = { error: "not_found", message: "Session not found" };
const INVALID_TOKEN_BODY = { error: "invalid_session_token", message: "The session token is absent or not valid." };
const SECRET = "verify-cost-route-secret-of-the-session-token-0123";
const START_WALL_MS = 1_700_000_000_000;
const CONNECT_TTL_MS = 60_000;
const DATA_TTL_MS = 86_400_000;
const STARTED_AT = 1_000_000;
const DURATION_MS = 5_750;

const TABLE_INPUT = {
  version: 1,
  currency: "USD",
  entries: [
    {
      stage: "stt",
      provider: "test",
      model: "test-stt",
      adapter: "fake-stt",
      unit: "usd_per_audio_minute",
      price: 0.006,
      sourceUrl: "https://example.test/prices",
      checkedOn: "2026-12-24",
    },
    {
      stage: "llm",
      provider: "test",
      model: "fake-qwen",
      adapter: "fake-llm",
      unit: "usd_per_million_tokens",
      inputPrice: 1,
      outputPrice: 2,
      sourceUrl: "https://example.test/prices",
      checkedOn: "2026-12-24",
    },
    {
      stage: "tts",
      provider: "test",
      model: "test-tts",
      adapter: "fake-tts",
      unit: "usd_per_thousand_characters",
      price: 0.03,
      sourceUrl: "https://example.test/prices",
      checkedOn: "2026-12-24",
    },
  ],
};
const TEST_TABLE: PriceTable = parsePriceTable(TABLE_INPUT);

/** The same table with each price times 10. */
const TEN_TIMES_INPUT = {
  ...TABLE_INPUT,
  entries: TABLE_INPUT.entries.map((entry) =>
    "price" in entry
      ? { ...entry, price: (entry.price as number) * 10 }
      : { ...entry, inputPrice: 10, outputPrice: 20 },
  ),
};

function row(turnId: number, stage: TurnUsageRow["stage"], adapter: string, model: string, counters: Partial<TurnUsageRow>): TurnUsageRow {
  return { turnId, stage, adapter, model, ...ZERO_USAGE_COUNTERS, ...counters } as TurnUsageRow;
}

/**
 * The usage of the known call (the hand values of apps/server/src/usage/call-cost.int.test.ts):
 * 2400 ms of STT audio, 65 prompt and 32 completion tokens in 3 requests (one row has turn ID 0, the
 * summary request), and 62 TTS characters. One llm row has 1 request with no usage report.
 */
const TURN_1_ROWS = [
  row(1, "stt", "fake-stt", "", { sttAudioMs: 1_100 }),
  row(1, "llm", "fake-llm", "fake-qwen", { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
  row(1, "tts", "fake-tts", "", { ttsChars: 31 }),
];
const TURN_2_ROWS = [
  row(2, "stt", "fake-stt", "", { sttAudioMs: 1_300 }),
  row(2, "tts", "fake-tts", "", { ttsChars: 31 }),
];
const SUMMARY_ROWS = [
  row(0, "llm", "fake-llm", "fake-qwen", { llmPromptTokens: 45, llmCompletionTokens: 22, llmRequests: 2, llmRequestsWithoutUsage: 1 }),
];

/** The expected 200 body of the known call with TEST_TABLE (hand values, 9 decimal places). */
function knownBody(sessionId: string, factor = 1) {
  return {
    session_id: sessionId,
    currency: "USD",
    total_usd: expect.closeTo(0.002229 * factor, 9),
    usd_per_minute: expect.closeTo(0.02325913043478261 * factor, 9),
    call_duration_ms: DURATION_MS,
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
        llm_requests: 3,
        llm_requests_without_usage: 1,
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

function expectExactKeys(body: Record<string, unknown>): void {
  expect(Object.keys(body)).toEqual(BODY_KEYS);
  for (const line of body.lines as Array<Record<string, unknown>>) {
    expect(Object.keys(line)).toEqual(LINE_KEYS);
  }
}

interface LogLine {
  readonly level?: number;
  readonly msg?: string;
  readonly path?: unknown;
  readonly reason?: unknown;
}

describe("cost route of the plan (verifier, S1)", () => {
  const tempDirs: string[] = [];
  const apps: FastifyInstance[] = [];
  const handles: DatabaseHandle[] = [];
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
    for (const handle of handles.splice(0)) {
      handle.close();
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
    vi.restoreAllMocks();
  });

  function tempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-cost-verify-"));
    tempDirs.push(dir);
    return dir;
  }

  /** Writes the known call, a call with no usage row and a call with no end time. Gives the path and the IDs. */
  function seedDatabase(): { databasePath: string; known: string; noUsage: string; notEnded: string } {
    const databasePath = path.join(tempDir(), "calls.db");
    const known = randomUUID();
    const noUsage = randomUUID();
    const notEnded = randomUUID();
    const handle = openDatabase(databasePath);
    try {
      const repo = new TurnRepository(handle.db);
      repo.createSession({ id: known, startedAt: STARTED_AT, timezone: "UTC", config: { mode: "agent" } });
      repo.flushTurn({ sessionId: known, usage: TURN_1_ROWS });
      repo.flushTurn({ sessionId: known, usage: TURN_2_ROWS });
      repo.endSession({ sessionId: known, endedAt: STARTED_AT + DURATION_MS, endReason: "user_end_call", usage: SUMMARY_ROWS });
      repo.createSession({ id: noUsage, startedAt: STARTED_AT, timezone: "UTC", config: { mode: "agent" } });
      repo.endSession({ sessionId: noUsage, endedAt: STARTED_AT + 5_000, endReason: "user_end_call" });
      repo.createSession({ id: notEnded, startedAt: STARTED_AT, timezone: "UTC", config: { mode: "agent" } });
      repo.flushTurn({ sessionId: notEnded, usage: TURN_1_ROWS });
    } finally {
      handle.close();
    }
    return { databasePath, known, noUsage, notEnded };
  }

  function openRepo(databasePath: string): TurnRepository {
    const handle = openDatabase(databasePath);
    handles.push(handle);
    return new TurnRepository(handle.db);
  }

  function capture(): { lines: () => LogLine[]; logger: BuildAppOptions["logger"] } {
    const raw: string[] = [];
    return {
      lines: () => raw.map((line) => JSON.parse(line) as LogLine),
      logger: { level: "info", stream: { write: (line: string) => void raw.push(line) } },
    };
  }

  async function makeApp(options: BuildAppOptions): Promise<FastifyInstance> {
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

  /** A Fastify app with only the cost route. The repository reads are spies. */
  async function makeRouteApp(
    databasePath: string,
    priceTable: PriceTable | null,
    isTokenValid: (sessionId: string, token: unknown) => boolean,
  ) {
    const repo = openRepo(databasePath);
    const getSession = vi.spyOn(repo, "getSession");
    const getTurnUsage = vi.spyOn(repo, "getTurnUsage");
    const app = Fastify({ logger: false });
    registerCallCostRoute(app, { repo, priceTable, isTokenValid });
    await app.ready();
    apps.push(app);
    return { app, repo, getSession, getTurnUsage };
  }

  async function get(app: FastifyInstance, url: string) {
    const res = await app.inject({ method: "GET", url });
    let body: Record<string, unknown> = {};
    try {
      body = res.json() as Record<string, unknown>;
    } catch {
      body = { unparsed: res.body };
    }
    return { status: res.statusCode, body, contentType: String(res.headers["content-type"] ?? "") };
  }

  describe("toCallCostResponse", () => {
    it("gives the 6 keys of the body and the 11 keys of each line, in the order of the plan, with no other key", () => {
      const rows = [
        row(1, "stt", "fake-stt", "", { sttAudioMs: 1_000, sttSource: "adapter" }),
        row(2, "stt", "fake-stt", "", { sttAudioMs: 500 }),
        ...SUMMARY_ROWS,
        row(1, "tts", "other-tts", "", { ttsChars: 9 }),
      ];
      const cost = computeCallCost(rows, TEST_TABLE, 60_000);
      const report: CallCostReport = {
        sessionId: "11111111-1111-4111-8111-111111111111",
        startedAt: 0,
        endedAt: 60_000,
        usage: rows,
        usageTotals: sumUsageCounters(rows),
        cost,
      };
      const before = JSON.stringify(report);

      const body = toCallCostResponse(report, "USD");

      expect(JSON.stringify(report)).toBe(before);
      expectExactKeys(body as unknown as Record<string, unknown>);
      expect(body).toEqual({
        session_id: "11111111-1111-4111-8111-111111111111",
        currency: "USD",
        total_usd: cost.totalUsd,
        usd_per_minute: cost.usdPerMinute,
        call_duration_ms: 60_000,
        lines: cost.lines.map((line) => ({
          stage: line.stage,
          adapter: line.adapter,
          model: line.model,
          cost_usd: line.costUsd,
          unknown_reason: line.unknownReason,
          stt_audio_ms: line.sttAudioMs,
          llm_prompt_tokens: line.llmPromptTokens,
          llm_completion_tokens: line.llmCompletionTokens,
          llm_requests: line.llmRequests,
          llm_requests_without_usage: line.llmRequestsWithoutUsage,
          tts_chars: line.ttsChars,
        })),
      });
      expect(body.lines).toHaveLength(cost.lines.length);
      expect(body.total_usd).toBeNull();
      expect(body.lines.map((line) => line.unknown_reason)).toEqual(cost.lines.map((line) => line.unknownReason));
      expect(body.lines.some((line) => line.unknown_reason === "no_price_entry")).toBe(true);
      expect(toCallCostResponse(report, "USD")).toEqual(body);
    });
  });

  describe("COST_UNAVAILABLE_BODY", () => {
    it("is exactly { error: cost_unavailable, message: The price table is not available }", () => {
      expect(COST_UNAVAILABLE_BODY).toEqual({ error: "cost_unavailable", message: "The price table is not available" });
      expect(Object.keys(COST_UNAVAILABLE_BODY)).toEqual(["error", "message"]);
    });
  });

  describe("loadPriceTableForApp", () => {
    it("gives the table of a valid file and makes no log call", () => {
      const file = path.join(tempDir(), "prices.json");
      writeFileSync(file, JSON.stringify(TABLE_INPUT));
      const log = { error: vi.fn() };
      expect(loadPriceTableForApp(file, log)).toEqual(loadPriceTable(file));
      expect(log.error).not.toHaveBeenCalled();
    });

    it("gives the default table for DEFAULT_PRICE_TABLE_PATH and makes no log call", () => {
      const log = { error: vi.fn() };
      expect(loadPriceTableForApp(DEFAULT_PRICE_TABLE_PATH, log)).toEqual(loadPriceTable());
      expect(log.error).not.toHaveBeenCalled();
    });

    it.each([
      ["a missing file", null],
      ["a file that is not valid JSON", "{ not json"],
      ["a file that is not a valid table", JSON.stringify({ version: 2, currency: "USD", entries: [] })],
    ] as const)("gives null and logs price_table_unavailable one time for %s", (_label, content) => {
      const file = path.join(tempDir(), "prices.json");
      if (content !== null) {
        writeFileSync(file, content);
      }
      let expectedReason = "";
      try {
        loadPriceTable(file);
      } catch (error) {
        expectedReason = (error as Error).message;
      }
      expect(expectedReason).not.toBe("");
      const log = { error: vi.fn() };

      expect(loadPriceTableForApp(file, log)).toBeNull();

      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error).toHaveBeenCalledWith({ path: file, reason: expectedReason }, "price_table_unavailable");
    });
  });

  describe("registerCallCostRoute: the sequence of the checks", () => {
    it("gives 400 for a malformed ID before the token check and before the price table check", async () => {
      const { databasePath } = seedDatabase();
      const { app, getSession, getTurnUsage } = await makeRouteApp(databasePath, null, () => false);
      for (const url of ["/sessions/not-a-uuid/cost", "/sessions/not-a-uuid/cost?token=x"]) {
        const res = await get(app, url);
        expect(res.status).toBe(400);
        expect(res.body).toStrictEqual(BAD_ID_BODY);
      }
      expect(getSession).not.toHaveBeenCalled();
      expect(getTurnUsage).not.toHaveBeenCalled();
    });

    it("gives 401 before the price table check and before a database read, for a stored and an unknown ID", async () => {
      const { databasePath, known } = seedDatabase();
      const { app, getSession, getTurnUsage } = await makeRouteApp(databasePath, null, () => false);
      for (const id of [known, randomUUID()]) {
        const res = await get(app, `/sessions/${id}/cost?token=wrong`);
        expect(res.status).toBe(401);
        expect(res.body).toStrictEqual(INVALID_TOKEN_BODY);
      }
      expect(getSession).not.toHaveBeenCalled();
      expect(getTurnUsage).not.toHaveBeenCalled();
    });

    it("gives the ID and the raw query token to isTokenValid", async () => {
      const { databasePath, known } = seedDatabase();
      const isTokenValid = vi.fn<(sessionId: string, token: unknown) => boolean>(() => true);
      const { app } = await makeRouteApp(databasePath, TEST_TABLE, isTokenValid);
      await get(app, `/sessions/${known}/cost?token=abc`);
      await get(app, `/sessions/${known}/cost`);
      expect(isTokenValid.mock.calls).toEqual([
        [known, "abc"],
        [known, undefined],
      ]);
    });

    it("gives 503 with COST_UNAVAILABLE_BODY before a database read when the price table is null", async () => {
      const { databasePath, known } = seedDatabase();
      const { app, getSession, getTurnUsage } = await makeRouteApp(databasePath, null, () => true);
      for (const id of [known, randomUUID()]) {
        const res = await get(app, `/sessions/${id}/cost`);
        expect(res.status).toBe(503);
        expect(res.contentType).toMatch(/^application\/json/);
        expect(res.body).toStrictEqual({ error: "cost_unavailable", message: "The price table is not available" });
      }
      expect(getSession).not.toHaveBeenCalled();
      expect(getTurnUsage).not.toHaveBeenCalled();
    });

    it("gives 404 for an unknown session", async () => {
      const { databasePath } = seedDatabase();
      const { app } = await makeRouteApp(databasePath, TEST_TABLE, () => true);
      const res = await get(app, `/sessions/${randomUUID()}/cost`);
      expect(res.status).toBe(404);
      expect(res.body).toStrictEqual(NOT_FOUND_BODY);
    });

    it("gives 200 with toCallCostResponse of buildCallCostReport and the hand values", async () => {
      const { databasePath, known } = seedDatabase();
      const { app, repo } = await makeRouteApp(databasePath, TEST_TABLE, () => true);
      const res = await get(app, `/sessions/${known}/cost`);
      expect(res.status).toBe(200);
      expect(res.contentType).toMatch(/^application\/json/);
      const report = buildCallCostReport(repo, known, TEST_TABLE);
      expect(report).not.toBeNull();
      expect(res.body).toStrictEqual(JSON.parse(JSON.stringify(toCallCostResponse(report as CallCostReport, "USD"))));
      expect(res.body).toEqual(knownBody(known));
      expectExactKeys(res.body);
    });

    it("gives lines [] and total_usd 0 for a call with no usage row, and null duration for a call with no end time", async () => {
      const { databasePath, noUsage, notEnded } = seedDatabase();
      const { app } = await makeRouteApp(databasePath, TEST_TABLE, () => true);
      const empty = await get(app, `/sessions/${noUsage}/cost`);
      expect(empty.status).toBe(200);
      expect(empty.body).toStrictEqual({
        session_id: noUsage,
        currency: "USD",
        total_usd: 0,
        usd_per_minute: 0,
        call_duration_ms: 5_000,
        lines: [],
      });
      const open = await get(app, `/sessions/${notEnded}/cost`);
      expect(open.status).toBe(200);
      expect(open.body.call_duration_ms).toBeNull();
      expect(open.body.usd_per_minute).toBeNull();
      expect(typeof open.body.total_usd).toBe("number");
    });
  });

  describe("buildApp: the price table option and the route", () => {
    it("uses the option priceTable, reads no file, and ignores priceTablePath", async () => {
      const { databasePath, known } = seedDatabase();
      const log = capture();
      const app = await makeApp({
        databasePath,
        logger: log.logger,
        priceTable: TEST_TABLE,
        priceTablePath: path.join(tempDir(), "missing-prices.json"),
      });
      const res = await get(app, `/sessions/${known}/cost`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(knownBody(known));
      expect(log.lines().filter((line) => line.msg === "price_table_unavailable")).toHaveLength(0);
    });

    it("loads the table one time at start: a change of the file after the start does not change the body", async () => {
      const { databasePath, known } = seedDatabase();
      const file = path.join(tempDir(), "prices.json");
      writeFileSync(file, JSON.stringify(TABLE_INPUT));
      const app = await makeApp({ databasePath, priceTablePath: file });
      expect((await get(app, `/sessions/${known}/cost`)).body).toEqual(knownBody(known));
      writeFileSync(file, JSON.stringify(TEN_TIMES_INPUT));
      expect((await get(app, `/sessions/${known}/cost`)).body).toEqual(knownBody(known));
      const later = await makeApp({ databasePath, priceTablePath: file });
      expect((await get(later, `/sessions/${known}/cost`)).body).toEqual(knownBody(known, 10));
    });

    it("uses the default price table file with no option: the body of buildCallCostReport and loadPriceTable()", async () => {
      const { databasePath, known } = seedDatabase();
      const app = await makeApp({ databasePath });
      const res = await get(app, `/sessions/${known}/cost`);
      expect(res.status).toBe(200);
      const report = buildCallCostReport(openRepo(databasePath), known, loadPriceTable());
      expect(res.body).toStrictEqual(JSON.parse(JSON.stringify(toCallCostResponse(report as CallCostReport, "USD"))));
      expect(res.body.total_usd).toBeNull();
      expect((res.body.lines as Array<Record<string, unknown>>).map((line) => line.unknown_reason)).toEqual([
        "no_price_entry",
        "no_price_entry",
        "no_price_entry",
      ]);
    });

    it("starts when the price table cannot load, logs 1 error line, and gives 503 at the cost route only", async () => {
      const { databasePath, known } = seedDatabase();
      const missing = path.join(tempDir(), "missing-prices.json");
      const log = capture();
      const app = await makeApp({ databasePath, logger: log.logger, priceTablePath: missing });
      const errors = log.lines().filter((line) => (line.level ?? 0) >= 50);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ level: 50, msg: "price_table_unavailable", path: missing });
      expect(typeof errors[0]?.reason).toBe("string");

      const down = await get(app, `/sessions/${known}/cost`);
      expect(down.status).toBe(503);
      expect(down.body).toStrictEqual({ error: "cost_unavailable", message: "The price table is not available" });
      expect((await get(app, `/sessions/${known}`)).status).toBe(200);
      expect((await get(app, "/sessions/not-a-uuid/cost")).status).toBe(400);
      expect(log.lines().filter((line) => (line.level ?? 0) >= 50)).toHaveLength(1);
    });

    it("writes no log line of its own for a request (only the request lines of Fastify)", async () => {
      const { databasePath, known } = seedDatabase();
      const log = capture();
      const app = await makeApp({ databasePath, logger: log.logger, priceTable: TEST_TABLE });
      const before = log.lines().length;
      await get(app, `/sessions/${known}/cost`);
      await get(app, `/sessions/${randomUUID()}/cost`);
      const during = log.lines().slice(before).map((line) => line.msg);
      expect(during.length).toBeGreaterThan(0);
      expect(during.filter((msg) => msg !== "incoming request" && msg !== "request completed")).toEqual([]);
    });

    it("uses the token check of the data routes: 401 with a secret and no token, 200 with a valid token", async () => {
      const { databasePath, known } = seedDatabase();
      const app = await makeApp({
        databasePath,
        priceTable: TEST_TABLE,
        sessionToken: { secret: SECRET },
        config: { sessionConnectTtlMs: CONNECT_TTL_MS, sessionDataTtlMs: DATA_TTL_MS },
        clock: { now: () => 0, wallNow: () => START_WALL_MS },
      });
      const token = createSessionToken({ secret: SECRET, sessionId: known, expiresAtMs: START_WALL_MS + CONNECT_TTL_MS });
      const refused = await get(app, `/sessions/${known}/cost`);
      expect(refused.status).toBe(401);
      expect(refused.body).toStrictEqual(INVALID_TOKEN_BODY);
      const ok = await get(app, `/sessions/${known}/cost?token=${encodeURIComponent(token)}`);
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual(knownBody(known));
    });
  });
});
