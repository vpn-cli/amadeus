import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { AgentHandlerOptions } from "../agent/handler.js";
import { buildApp, type BuildAppOptions } from "../app.js";
import { VirtualClock } from "../runtime/clock.js";
import { rawDataToUtf8 } from "../ws/raw-data.js";
import { REFUSALS, refusalBody } from "./refusal.js";
import { checkSessionToken, createSessionToken } from "./session-token.js";

const ENV_NAMES = [
  "SESSION_TOKEN_SECRET",
  "SESSION_CONNECT_TTL_MS",
  "SESSION_DATA_TTL_MS",
  "ALLOWED_ORIGINS",
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
  "TRUSTED_PROXY_HOPS",
] as const;

const SECRET = "tokdata-secret-of-the-read-life-of-call-data";
/** The start wall time of VirtualClock. POST /sessions at this time makes each token of this file. */
const START_WALL_MS = 1_700_000_000_000;
const CONNECT_TTL_MS = 60_000;
/** The default of SESSION_DATA_TTL_MS. */
const DATA_TTL_MS = 86_400_000;
const EXPIRES = START_WALL_MS + CONNECT_TTL_MS;
const TOKEN_BODY = refusalBody(REFUSALS.invalid_session_token);

const RECORD_ROUTES = [
  (id: string) => `/sessions/${id}/record`,
  (id: string) => `/sessions/${id}/record/mic.wav`,
  (id: string) => `/sessions/${id}/record/agent.wav`,
] as const;

const FAKE_AGENT_OPTIONS: AgentHandlerOptions = {
  createAdapters: ({ scheduler }) => ({
    vadAdapter: new FakeVadAdapter({ labels: [] }),
    sttAdapter: new FakeSttAdapter({ scheduler, defaultText: "Hello." }),
    llmAdapters: [new FakeLlmAdapter({ scheduler })],
    ttsAdapter: new FakeTtsAdapter({ scheduler }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
  }),
};

interface StoredSession {
  readonly id: string;
  readonly token: string | undefined;
}

interface RecordFiles {
  readonly id: string;
  /** The expected bytes for each record route path of this ID. */
  readonly bytes: ReadonlyMap<string, Uint8Array>;
}

interface LogLine {
  readonly msg?: unknown;
  readonly ttl_ms?: unknown;
  readonly data_ttl_ms?: unknown;
}

const tokenOf = (sessionId: string): string =>
  createSessionToken({ secret: SECRET, sessionId, expiresAtMs: EXPIRES });

function assert401(res: LightMyRequestResponse): void {
  expect(res.statusCode).toBe(401);
  expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
  expect(res.json()).toStrictEqual({
    error: "invalid_session_token",
    message: "The session token is absent or not valid.",
  });
  expect(res.json()).toStrictEqual(TOKEN_BODY);
  expect(res.headers["www-authenticate"]).toBeUndefined();
}

describe("the read life of call data (SESSION_DATA_TTL_MS)", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];
  const dirs: string[] = [];
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      savedEnv.set(name, process.env[name]);
      delete process.env[name];
    }
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    }
    for (const app of apps.splice(0)) {
      await app.close();
    }
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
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

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "tokdata-life-"));
    dirs.push(dir);
    return dir;
  }

  /** Writes the 3 record files of a new session ID, as the call recorder names them. */
  async function writeRecordFiles(dir: string): Promise<RecordFiles> {
    const id = randomUUID();
    const manifest = new TextEncoder().encode(`${JSON.stringify({ version: 1, session_id: id })}\n`);
    const mic = new Uint8Array([82, 73, 70, 70, 1, 2, 3]);
    const agent = new Uint8Array([82, 73, 70, 70, 4, 5, 6, 7]);
    await writeFile(path.join(dir, `${id}.json`), manifest);
    await writeFile(path.join(dir, `${id}.mic.wav`), mic);
    await writeFile(path.join(dir, `${id}.agent.wav`), agent);
    return {
      id,
      bytes: new Map([
        [`/sessions/${id}/record`, manifest],
        [`/sessions/${id}/record/mic.wav`, mic],
        [`/sessions/${id}/record/agent.wav`, agent],
      ]),
    };
  }

  async function startApp(
    dir: string,
    options: BuildAppOptions = {},
  ): Promise<{ app: FastifyInstance; wsUrl: string }> {
    const app = await buildApp({
      logger: false,
      webClientDir: null,
      voiceMode: "agent",
      agentOptions: FAKE_AGENT_OPTIONS,
      callRecord: { enabled: true, dir },
      ...options,
    });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    return { app, wsUrl: baseUrl.replace(/^http/i, "ws") };
  }

  function startTokenApp(dir: string, clock: VirtualClock, options: BuildAppOptions = {}) {
    return startApp(dir, {
      sessionToken: { secret: SECRET },
      clock,
      config: { sessionConnectTtlMs: CONNECT_TTL_MS },
      ...options,
    });
  }

  /**
   * Stores a session: POST /sessions, then /ws/voice with the token of the response,
   * session_start and session_ready. The server stores the session at session_start.
   */
  async function storeSession(app: FastifyInstance, wsUrl: string): Promise<StoredSession> {
    const created = await app.inject({ method: "POST", url: "/sessions" });
    expect(created.statusCode).toBe(201);
    const body = created.json<{ session_id: string; token?: string }>();
    const tokenPart = body.token === undefined ? "" : `&token=${body.token}`;
    const ws = new WebSocket(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(body.session_id)}${tokenPart}`,
    );
    sockets.push(ws);
    const types: string[] = [];
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        types.push((JSON.parse(rawDataToUtf8(data)) as { type: string }).type);
      }
    });
    const closed = new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));
      ws.once("unexpected-response", () => reject(new Error("upgrade refused")));
    });
    ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await vi.waitFor(
      () => {
        expect(types).toContain("session_ready");
      },
      { timeout: 5_000, interval: 10 },
    );
    ws.send(JSON.stringify({ type: "end_call" }));
    await closed;
    return { id: body.session_id, token: body.token };
  }

  /** Opens /ws/voice with a real client. Gives the HTTP status and the body of a refusal, or "open". */
  function attemptUpgrade(
    wsUrl: string,
    target: string,
  ): Promise<{ readonly status: number | "open"; readonly body: string }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}${target}`);
      sockets.push(ws);
      ws.once("open", () => resolve({ status: "open", body: "" }));
      ws.once("error", (err) => reject(err));
      ws.once("unexpected-response", (_req: ClientRequest, res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      });
    });
  }

  /** Each of the 5 routes gives the result of today for a token that the server accepts. */
  async function expectReadAccepted(
    app: FastifyInstance,
    stored: StoredSession,
    rec: RecordFiles,
    query: (id: string) => string = (id) => `?token=${tokenOf(id)}`,
  ): Promise<void> {
    const session = await app.inject({ method: "GET", url: `/sessions/${stored.id}${query(stored.id)}` });
    expect(session.statusCode).toBe(200);
    expect(session.json<{ session: { id: string } }>().session.id).toBe(stored.id);
    const summary = await app.inject({
      method: "GET",
      url: `/sessions/${stored.id}/summary${query(stored.id)}`,
    });
    expect(summary.statusCode).toBe(404);
    expect(summary.json<{ error: string }>().error).toBe("summary_not_found");
    for (const route of RECORD_ROUTES) {
      const target = route(rec.id);
      const res = await app.inject({ method: "GET", url: `${target}${query(rec.id)}` });
      expect(res.statusCode, target).toBe(200);
      expect(new Uint8Array(res.rawPayload)).toStrictEqual(rec.bytes.get(target));
    }
  }

  /** Each of the 5 routes gives the 401 of today. */
  async function expectReadRefused(
    app: FastifyInstance,
    stored: StoredSession,
    rec: RecordFiles,
  ): Promise<void> {
    assert401(await app.inject({ method: "GET", url: `/sessions/${stored.id}?token=${tokenOf(stored.id)}` }));
    assert401(
      await app.inject({ method: "GET", url: `/sessions/${stored.id}/summary?token=${tokenOf(stored.id)}` }),
    );
    for (const route of RECORD_ROUTES) {
      assert401(await app.inject({ method: "GET", url: `${route(rec.id)}?token=${tokenOf(rec.id)}` }));
    }
  }

  it("accepts a read at each of the 5 routes at the connect life + 1 ms", async () => {
    const clock = new VirtualClock();
    const dir = await tempDir();
    const { app, wsUrl } = await startTokenApp(dir, clock);
    const stored = await storeSession(app, wsUrl);
    expect(stored.token).toBe(tokenOf(stored.id));
    const rec = await writeRecordFiles(dir);
    clock.advance(CONNECT_TTL_MS + 1);
    expect(clock.wallNow()).toBe(EXPIRES + 1);
    // The connect check refuses the token at this time.
    expect(
      checkSessionToken({ secret: SECRET, sessionId: stored.id, token: stored.token, nowMs: clock.wallNow() }),
    ).toEqual({ ok: false, reason: "expired" });
    await expectReadAccepted(app, stored, rec);
  });

  it("accepts a read at the data life and gives 401 at the data life + 1 ms, at each of the 5 routes", async () => {
    const clock = new VirtualClock();
    const dir = await tempDir();
    const { app, wsUrl } = await startTokenApp(dir, clock);
    const stored = await storeSession(app, wsUrl);
    const rec = await writeRecordFiles(dir);
    clock.advance(DATA_TTL_MS);
    expect(clock.wallNow()).toBe(EXPIRES - CONNECT_TTL_MS + DATA_TTL_MS);
    await expectReadAccepted(app, stored, rec);
    clock.advance(1);
    await expectReadRefused(app, stored, rec);
  });

  it("gives the refusal of today to an upgrade at the connect life + 1 ms, and accepts a read with the same token", async () => {
    const clock = new VirtualClock();
    const { app, wsUrl } = await startTokenApp(await tempDir(), clock);
    const created = await app.inject({ method: "POST", url: "/sessions" });
    expect(created.statusCode).toBe(201);
    const s = created.json<{ session_id: string; token: string; token_expires_at: number }>();
    expect(s.token_expires_at).toBe(EXPIRES);
    const voiceUrl = `/ws/voice?session_id=${encodeURIComponent(s.session_id)}&token=${s.token}`;
    clock.advance(CONNECT_TTL_MS + 1);

    assert401(await app.inject({ method: "GET", url: voiceUrl }));
    const upgrade = await attemptUpgrade(wsUrl, voiceUrl);
    expect(upgrade.status).toBe(401);
    expect(JSON.parse(upgrade.body)).toStrictEqual(TOKEN_BODY);

    // The same token at the same time passes the token check of a data route.
    // The session has no stored call, so the result is the 404 of today.
    const read = await app.inject({ method: "GET", url: `/sessions/${s.session_id}?token=${s.token}` });
    expect(read.statusCode).toBe(404);
    expect(read.json()).toStrictEqual({ error: "not_found", message: "Session not found" });
  });

  it("uses SESSION_DATA_TTL_MS from the environment", async () => {
    process.env.SESSION_DATA_TTL_MS = "120000";
    const clock = new VirtualClock();
    const dir = await tempDir();
    const { app } = await startTokenApp(dir, clock);
    const rec = await writeRecordFiles(dir);
    const unknown = randomUUID();
    clock.advance(120_000);
    for (const route of RECORD_ROUTES) {
      expect((await app.inject({ method: "GET", url: `${route(rec.id)}?token=${tokenOf(rec.id)}` })).statusCode).toBe(
        200,
      );
    }
    const before = await app.inject({ method: "GET", url: `/sessions/${unknown}?token=${tokenOf(unknown)}` });
    expect(before.statusCode).toBe(404);
    clock.advance(1);
    for (const route of RECORD_ROUTES) {
      assert401(await app.inject({ method: "GET", url: `${route(rec.id)}?token=${tokenOf(rec.id)}` }));
    }
    assert401(await app.inject({ method: "GET", url: `/sessions/${unknown}?token=${tokenOf(unknown)}` }));
  });

  it("uses the option config.sessionDataTtlMs of buildApp", async () => {
    const clock = new VirtualClock();
    const dir = await tempDir();
    const { app } = await startTokenApp(dir, clock, {
      config: { sessionConnectTtlMs: CONNECT_TTL_MS, sessionDataTtlMs: 90_000 },
    });
    const id = randomUUID();
    const url = `/sessions/${id}/summary?token=${tokenOf(id)}`;
    clock.advance(90_000);
    const inLife = await app.inject({ method: "GET", url });
    expect(inLife.statusCode).toBe(404);
    expect(inLife.json<{ error: string }>().error).toBe("not_found");
    clock.advance(1);
    assert401(await app.inject({ method: "GET", url }));
  });

  it("with no secret, gives the result of today after the data life, with and without a token", async () => {
    const clock = new VirtualClock();
    const dir = await tempDir();
    const { app, wsUrl } = await startApp(dir, { clock });
    const stored = await storeSession(app, wsUrl);
    expect(stored.token).toBeUndefined();
    const rec = await writeRecordFiles(dir);
    clock.advance(DATA_TTL_MS + 1);
    await expectReadAccepted(app, stored, rec, () => "");
    await expectReadAccepted(app, stored, rec);
  });

  it("stops the start for a wrong SESSION_DATA_TTL_MS, before the server listens", async () => {
    process.env.SESSION_DATA_TTL_MS = "1.5";
    await expect(buildApp({ logger: false, webClientDir: null })).rejects.toThrow(
      "SESSION_DATA_TTL_MS must be an integer in ms, written with digits only, or no value.",
    );
    process.env.SESSION_DATA_TTL_MS = "59999";
    await expect(buildApp({ logger: false, webClientDir: null })).rejects.toThrow(
      "SESSION_DATA_TTL_MS (59999) must be equal to or larger than SESSION_CONNECT_TTL_MS (60000).",
    );
    delete process.env.SESSION_DATA_TTL_MS;
    await expect(
      buildApp({ logger: false, webClientDir: null, config: { sessionDataTtlMs: 59_999 } }),
    ).rejects.toThrow(
      "SESSION_DATA_TTL_MS (59999) must be equal to or larger than SESSION_CONNECT_TTL_MS (60000).",
    );
    await expect(
      buildApp({ logger: false, webClientDir: null, config: { sessionConnectTtlMs: 86_400_001 } }),
    ).rejects.toThrow(
      "SESSION_DATA_TTL_MS (86400000) must be equal to or larger than SESSION_CONNECT_TTL_MS (86400001).",
    );
  });

  it("logs the data life as data_ttl_ms in the line session_token_on, with no secret", async () => {
    const lines: string[] = [];
    await startTokenApp(await tempDir(), new VirtualClock(), {
      logger: {
        level: "info",
        stream: {
          write: (line: string) => {
            lines.push(line);
          },
        },
      },
    });
    const on = lines.map((line) => JSON.parse(line) as LogLine).filter((line) => line.msg === "session_token_on");
    expect(on).toHaveLength(1);
    expect(on[0]?.ttl_ms).toBe(CONNECT_TTL_MS);
    expect(on[0]?.data_ttl_ms).toBe(DATA_TTL_MS);
    expect(lines.filter((line) => line.includes(SECRET))).toStrictEqual([]);
  });
});
