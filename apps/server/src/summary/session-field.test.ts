import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GetSessionResponseSchema } from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionToken } from "../abuse/session-token.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { AdapterError } from "../adapters/types.js";
import { buildApp, getCallSummarizer, type BuildAppOptions } from "../app.js";
import { openDatabase } from "../db/client.js";
import { TurnRepository } from "../db/repo.js";
import { CallSummaryRepository } from "../db/summary-repo.js";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import type { CallSummaryReason } from "./types.js";

/** The environment variables that a test of this file changes. afterEach restores them. */
const ENV_NAMES = [
  "CALL_SUMMARY",
  "CALL_SUMMARY_MODEL",
  "CALL_SUMMARY_TIMEOUT_MS",
  "VOICE_ADAPTERS",
  "LLM_PROVIDER",
  "SESSION_TOKEN_SECRET",
  "SESSION_CONNECT_TTL_MS",
  "SESSION_DATA_TTL_MS",
] as const;

/** A reply with 2 orders. The parser accepts it, so the status is ok. */
const REPLY_2_ORDERS =
  '{"intent":"Check two orders","orders":[{"order_id":"1042","status":"shipped"},{"order_id":"2077","status":null}],"result":"The agent gave the status of order 1042.","follow_up":"Send the tracking link of order 2077."}';

const SECRET = "sumfield-secret-of-the-session-route-test";
const START_WALL_MS = 1_700_000_000_000;
const CONNECT_TTL_MS = 60_000;
const DATA_TTL_MS = 86_400_000;

/** A copy of the body with no key summary. */
function withNoSummary(body: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...body };
  delete copy.summary;
  return copy;
}

interface SeedSession {
  readonly id: string;
  readonly userTurn: boolean;
  /** A summary row that the test writes before the app starts. */
  readonly stored?: { readonly status: "failed" | "skipped"; readonly reason: CallSummaryReason };
}

describe("GET /sessions/:id: the key summary", () => {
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

  /** Writes the sessions to a new SQLite file. Gives the path of the file. */
  function seedDatabase(seeds: readonly SeedSession[]): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-sumfield-"));
    tempDirs.push(dir);
    const databasePath = path.join(dir, "calls.db");
    const handle = openDatabase(databasePath);
    try {
      const turns = new TurnRepository(handle.db);
      const summaries = new CallSummaryRepository(handle.db);
      seeds.forEach((seed, index) => {
        const startedAt = 1_000_000 + index * 10_000;
        turns.createSession({ id: seed.id, startedAt, timezone: "UTC", config: { mode: "agent" } });
        if (seed.userTurn) {
          turns.flushTurn({
            sessionId: seed.id,
            userTurn: { turnId: 1, text: "Where are orders 1042 and 2077?", createdAt: startedAt + 1_000 },
            agentTurn: {
              turnId: 1,
              text: "Order 1042 is shipped.",
              spokenText: null,
              playedMs: 1_200,
              interrupted: false,
              heardEstimated: false,
              createdAt: startedAt + 2_000,
            },
          });
        }
        turns.endSession({ sessionId: seed.id, endedAt: startedAt + 5_000, endReason: "user_end_call" });
        if (seed.stored !== undefined) {
          const inserted = summaries.insert({
            sessionId: seed.id,
            status: seed.stored.status,
            fields: null,
            reason: seed.stored.reason,
            model: "openai/gpt-oss-20b",
            promptVersion: "summary-v1",
            createdAt: startedAt + 6_000,
          });
          expect(inserted).toBe(true);
        }
      });
    } finally {
      handle.close();
    }
    return databasePath;
  }

  /** The body of GET /sessions/:id that the repository gives, before the app adds the key summary. */
  function storedSessionBody(databasePath: string, id: string): unknown {
    const handle = openDatabase(databasePath);
    try {
      return JSON.parse(JSON.stringify(new TurnRepository(handle.db).getSession(id)));
    } finally {
      handle.close();
    }
  }

  async function makeApp(options: BuildAppOptions): Promise<FastifyInstance> {
    const app = await buildApp({ logger: false, voiceMode: "agent", ...options });
    apps.push(app);
    return app;
  }

  async function getJson(app: FastifyInstance, url: string) {
    const res = await app.inject({ method: "GET", url });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  }

  /**
   * GET /sessions/:id has the key summary. Its value is the body of GET /sessions/:id/summary
   * of the same session, with no session_id. The other keys are the stored record, as before.
   */
  async function expectSameSummary(
    app: FastifyInstance,
    databasePath: string,
    id: string,
    query = "",
  ): Promise<Record<string, unknown>> {
    const session = await getJson(app, `/sessions/${id}${query}`);
    const summary = await getJson(app, `/sessions/${id}/summary${query}`);
    expect(session.status).toBe(200);
    expect(summary.status).toBe(200);
    expect(Object.keys(session.body)).toContain("summary");
    const { session_id: summarySessionId, ...summaryWithNoId } = summary.body;
    expect(summarySessionId).toBe(id);
    expect(session.body.summary).toStrictEqual(summaryWithNoId);
    expect(withNoSummary(session.body)).toStrictEqual(storedSessionBody(databasePath, id));
    const parsed = GetSessionResponseSchema.safeParse(session.body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.summary).toStrictEqual(summaryWithNoId);
    }
    return session.body.summary as Record<string, unknown>;
  }

  it("gives summary null when no summary is stored, with the default config (CALL_SUMMARY off)", async () => {
    const withNoRow = randomUUID();
    const withNoTurn = randomUUID();
    const databasePath = seedDatabase([
      { id: withNoRow, userTurn: true },
      { id: withNoTurn, userTurn: false },
    ]);
    const app = await makeApp({ databasePath });
    expect(getCallSummarizer(app)).toBeNull();

    for (const id of [withNoRow, withNoTurn]) {
      const session = await getJson(app, `/sessions/${id}`);
      expect(session.status).toBe(200);
      expect(Object.keys(session.body)).toEqual(["session", "transcript", "metrics", "errors", "summary"]);
      expect(session.body.summary).toBeNull();
      expect(withNoSummary(session.body)).toStrictEqual(storedSessionBody(databasePath, id));
      expect(GetSessionResponseSchema.parse(session.body).summary).toBeNull();
      const summary = await getJson(app, `/sessions/${id}/summary`);
      expect(summary.status).toBe(404);
      expect(summary.body.error).toBe("summary_not_found");
    }
  });

  it("gives the stored summary of the session with CALL_SUMMARY off", async () => {
    const id = randomUUID();
    const databasePath = seedDatabase([
      { id, userTurn: true, stored: { status: "failed", reason: "timeout" } },
    ]);
    const app = await makeApp({ databasePath });
    expect(getCallSummarizer(app)).toBeNull();
    const summary = await expectSameSummary(app, databasePath, id);
    expect(summary).toMatchObject({ status: "failed", reason: "timeout", intent: null, orders: null });
  });

  it("gives each session its own summary, equal to the body of GET /sessions/:id/summary (FakeLlmAdapter)", async () => {
    const ok = randomUUID();
    const invalid = randomUUID();
    const llmError = randomUUID();
    const skipped = randomUUID();
    const timeout = randomUUID();
    const shutdown = randomUUID();
    const pending = randomUUID();
    const databasePath = seedDatabase([
      { id: ok, userTurn: true },
      { id: invalid, userTurn: true },
      { id: llmError, userTurn: true },
      { id: skipped, userTurn: false },
      { id: timeout, userTurn: true, stored: { status: "failed", reason: "timeout" } },
      { id: shutdown, userTurn: true, stored: { status: "failed", reason: "shutdown" } },
      { id: pending, userTurn: true },
    ]);
    const summaryLlm = new FakeLlmAdapter({
      scheduler: new VirtualTimerScheduler(new VirtualClock()),
      model: "fake-summary",
      responses: [
        { kind: "reply", text: REPLY_2_ORDERS, latencyMs: 0 },
        { kind: "reply", text: "This is not JSON.", latencyMs: 0 },
        {
          kind: "error",
          error: new AdapterError({
            stage: "llm",
            code: "llm_stream_error",
            message: "upstream failed",
            retryable: true,
            statusCode: 503,
          }),
          latencyMs: 0,
        },
      ],
    });
    const app = await makeApp({
      databasePath,
      summary: { enabled: true, model: "fake-summary", timeoutMs: 60_000 },
      summaryLlm,
    });
    const summarizer = getCallSummarizer(app);
    expect(summarizer).not.toBeNull();
    for (const id of [ok, invalid, llmError, skipped]) {
      summarizer!.schedule(id);
      await summarizer!.whenIdle();
    }
    expect(summaryLlm.recordedCalls).toHaveLength(3);
    expect(summaryLlm.recordedCalls.every((call) => call.tools.length === 0)).toBe(true);

    const okSummary = await expectSameSummary(app, databasePath, ok);
    expect(okSummary).toMatchObject({
      status: "ok",
      intent: "Check two orders",
      orders: [
        { order_id: "1042", status: "shipped" },
        { order_id: "2077", status: null },
      ],
      result: "The agent gave the status of order 1042.",
      follow_up: "Send the tracking link of order 2077.",
      model: "fake-summary",
      prompt_version: "summary-v1",
      reason: null,
    });
    expect(Object.keys(okSummary).sort()).toEqual(
      ["created_at", "follow_up", "intent", "model", "orders", "prompt_version", "reason", "result", "status"],
    );

    const expected: ReadonlyArray<readonly [string, string, string]> = [
      [invalid, "failed", "invalid_reply"],
      [llmError, "failed", "llm_error"],
      [skipped, "skipped", "no_user_turn"],
      [timeout, "failed", "timeout"],
      [shutdown, "failed", "shutdown"],
    ];
    for (const [id, status, reason] of expected) {
      const summary = await expectSameSummary(app, databasePath, id);
      expect(summary).toMatchObject({
        status,
        reason,
        intent: null,
        orders: null,
        result: null,
        follow_up: null,
      });
    }

    // A session with no stored row: the key is there, with null.
    const open = await getJson(app, `/sessions/${pending}`);
    expect(open.status).toBe(200);
    expect(Object.keys(open.body)).toContain("summary");
    expect(open.body.summary).toBeNull();
  });

  it("keeps the token check: 401 with no token and no read, 200 with the summary with a valid token", async () => {
    const id = randomUUID();
    const databasePath = seedDatabase([
      { id, userTurn: false, stored: { status: "skipped", reason: "no_user_turn" } },
    ]);
    const app = await makeApp({
      databasePath,
      sessionToken: { secret: SECRET },
      config: { sessionConnectTtlMs: CONNECT_TTL_MS, sessionDataTtlMs: DATA_TTL_MS },
      clock: { now: () => 0, wallNow: () => START_WALL_MS },
    });
    const token = createSessionToken({
      secret: SECRET,
      sessionId: id,
      expiresAtMs: START_WALL_MS + CONNECT_TTL_MS,
    });

    for (const query of ["", "?token=not-a-valid-token"]) {
      const refused = await getJson(app, `/sessions/${id}${query}`);
      expect(refused.status).toBe(401);
      expect(refused.body).toStrictEqual({
        error: "invalid_session_token",
        message: "The session token is absent or not valid.",
      });
    }
    const otherToken = createSessionToken({
      secret: SECRET,
      sessionId: randomUUID(),
      expiresAtMs: START_WALL_MS + CONNECT_TTL_MS,
    });
    expect((await getJson(app, `/sessions/${id}?token=${encodeURIComponent(otherToken)}`)).status).toBe(401);

    const summary = await expectSameSummary(app, databasePath, id, `?token=${encodeURIComponent(token)}`);
    expect(summary).toMatchObject({ status: "skipped", reason: "no_user_turn" });
  });

  it("gives 400 for a bad ID and 404 for an unknown session, with no key summary", async () => {
    const databasePath = seedDatabase([]);
    const app = await makeApp({ databasePath });
    const bad = await getJson(app, "/sessions/not-a-uuid");
    expect(bad.status).toBe(400);
    expect(bad.body).toStrictEqual({ error: "bad_request", message: "Malformed session id" });
    const unknown = await getJson(app, `/sessions/${randomUUID()}`);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toStrictEqual({ error: "not_found", message: "Session not found" });
  });
});
