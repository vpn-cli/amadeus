import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { AgentHandlerOptions } from "../agent/handler.js";
import { buildApp, type BuildAppOptions } from "../app.js";
import { registerCallRecordRoutes } from "../record/routes.js";
import { VirtualClock } from "../runtime/clock.js";
import { rawDataToUtf8 } from "../ws/raw-data.js";
import { REFUSALS, refusalBody } from "./refusal.js";
import { createSessionToken } from "./session-token.js";

const ENV_NAMES = [
  "SESSION_TOKEN_SECRET",
  "SESSION_DATA_TTL_MS",
  "ALLOWED_ORIGINS",
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
  "TRUSTED_PROXY_HOPS",
] as const;

const SECRET = "worker-S5-secret-of-the-session-token-data-routes";
const OTHER_SECRET = "worker-S5-a-different-secret-of-the-data-routes";
/** The start wall time of VirtualClock plus the life of 60 000 ms. */
const EXPIRES = 1_700_000_060_000;
const TOKEN_BODY = refusalBody(REFUSALS.invalid_session_token);
const BAD_ID_BODY = { error: "bad_request", message: "Malformed session id" };

const SESSION_ROUTES = [
  (id: string) => `/sessions/${id}`,
  (id: string) => `/sessions/${id}/summary`,
] as const;
const RECORD_ROUTES = [
  (id: string) => `/sessions/${id}/record`,
  (id: string) => `/sessions/${id}/record/mic.wav`,
  (id: string) => `/sessions/${id}/record/agent.wav`,
] as const;
const ALL_ROUTES = [...SESSION_ROUTES, ...RECORD_ROUTES];

const FAKE_AGENT_OPTIONS: AgentHandlerOptions = {
  createAdapters: ({ scheduler }) => ({
    vadAdapter: new FakeVadAdapter({ labels: [] }),
    sttAdapter: new FakeSttAdapter({ scheduler, defaultText: "Hello." }),
    llmAdapters: [new FakeLlmAdapter({ scheduler })],
    ttsAdapter: new FakeTtsAdapter({ scheduler }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
  }),
};

interface LogLine {
  readonly msg?: unknown;
  readonly req?: { readonly url?: unknown };
}

interface Record3 {
  readonly id: string;
  /** The expected bytes for each record route path of this ID. */
  readonly bytes: ReadonlyMap<string, Uint8Array>;
}

const tokenOf = (sessionId: string, secret: string = SECRET): string =>
  createSessionToken({ secret, sessionId, expiresAtMs: EXPIRES });

/** Changes the last character of a token. */
const lastChanged = (token: string): string =>
  `${token.slice(0, -1)}${token.endsWith("x") ? "y" : "x"}`;

const urlOf = (target: string, query?: string): string =>
  query === undefined ? target : `${target}?${query}`;

function assert401(res: LightMyRequestResponse): void {
  expect(res.statusCode).toBe(401);
  expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
  expect(res.json()).toStrictEqual({
    error: "invalid_session_token",
    message: "The session token is absent or not valid.",
  });
  expect(res.json()).toStrictEqual(TOKEN_BODY);
}

function view(res: LightMyRequestResponse) {
  return {
    status: res.statusCode,
    contentType: res.headers["content-type"],
    length: res.headers["content-length"],
    body: res.body,
  };
}

describe("the session token at the 5 routes that return call data", () => {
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
    const dir = await mkdtemp(path.join(os.tmpdir(), "worker-s5-token-"));
    dirs.push(dir);
    return dir;
  }

  /** Writes the 3 record files of a new session ID, as the call recorder names them. */
  async function writeRecordFiles(dir: string): Promise<Record3> {
    const id = randomUUID();
    const manifest = new TextEncoder().encode(`${JSON.stringify({ version: 1, session_id: id })}\n`);
    const mic = new Uint8Array([82, 73, 70, 70, 10, 11, 12]);
    const agent = new Uint8Array([82, 73, 70, 70, 20, 21, 22, 23]);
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

  function startTokenApp(dir: string, options: BuildAppOptions = {}) {
    return startApp(dir, {
      sessionToken: { secret: SECRET },
      clock: new VirtualClock(),
      config: { sessionConnectTtlMs: 60_000 },
      ...options,
    });
  }

  /**
   * Stores a session: POST /sessions, then /ws/voice with the token of the response,
   * session_start and session_ready. The server stores the session at session_start.
   */
  async function storeSession(
    app: FastifyInstance,
    wsUrl: string,
  ): Promise<{ readonly id: string; readonly token: string | undefined }> {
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

  it("gives the 400 of a malformed ID before the token check, with and without a token", async () => {
    const { app } = await startTokenApp(await tempDir());
    for (const route of ALL_ROUTES) {
      for (const query of [undefined, `token=${tokenOf("not-a-uuid")}`, "token=abc"]) {
        const res = await app.inject({ method: "GET", url: urlOf(route("not-a-uuid"), query) });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toStrictEqual(BAD_ID_BODY);
      }
    }
  });

  it("gives 401 invalid_session_token for each token that is not valid at each route", async () => {
    const dir = await tempDir();
    const { app, wsUrl } = await startTokenApp(dir);
    const stored = await storeSession(app, wsUrl);
    const rec = await writeRecordFiles(dir);
    const cases = (id: string): Array<string | undefined> => {
      const valid = tokenOf(id);
      return [
        undefined,
        "token=",
        "token=abc",
        `token=${lastChanged(valid)}`,
        `token=${tokenOf(randomUUID())}`,
        `token=${tokenOf(id, OTHER_SECRET)}`,
        `token=${valid}&token=${valid}`,
      ];
    };
    for (const route of SESSION_ROUTES) {
      for (const query of cases(stored.id)) {
        assert401(await app.inject({ method: "GET", url: urlOf(route(stored.id), query) }));
      }
    }
    for (const route of RECORD_ROUTES) {
      for (const query of cases(rec.id)) {
        assert401(await app.inject({ method: "GET", url: urlOf(route(rec.id), query) }));
      }
    }
  });

  it("gives the same 401 for a known and an unknown session ID, so a refusal does not show a session", async () => {
    const dir = await tempDir();
    const { app, wsUrl } = await startTokenApp(dir);
    const stored = await storeSession(app, wsUrl);
    const rec = await writeRecordFiles(dir);
    const unknown = randomUUID();
    for (const route of SESSION_ROUTES) {
      const known = await app.inject({ method: "GET", url: route(stored.id) });
      const other = await app.inject({ method: "GET", url: route(unknown) });
      assert401(known);
      expect(view(known)).toStrictEqual(view(other));
      expect(Object.keys(known.headers).sort()).toStrictEqual(Object.keys(other.headers).sort());
    }
    for (const route of RECORD_ROUTES) {
      const known = await app.inject({ method: "GET", url: route(rec.id) });
      const other = await app.inject({ method: "GET", url: route(unknown) });
      assert401(known);
      expect(view(known)).toStrictEqual(view(other));
      expect(Object.keys(known.headers).sort()).toStrictEqual(Object.keys(other.headers).sort());
    }
  });

  it("gives the result of today for a valid token", async () => {
    const dir = await tempDir();
    const { app, wsUrl } = await startTokenApp(dir);
    const stored = await storeSession(app, wsUrl);
    expect(stored.token).toBe(tokenOf(stored.id));
    const rec = await writeRecordFiles(dir);
    const unknown = randomUUID();

    const session = await app.inject({ method: "GET", url: `/sessions/${stored.id}?token=${tokenOf(stored.id)}` });
    expect(session.statusCode).toBe(200);
    expect(session.json<{ session: { id: string } }>().session.id).toBe(stored.id);
    const noSession = await app.inject({ method: "GET", url: `/sessions/${unknown}?token=${tokenOf(unknown)}` });
    expect(noSession.statusCode).toBe(404);
    expect(noSession.json()).toStrictEqual({ error: "not_found", message: "Session not found" });

    const summary = await app.inject({
      method: "GET",
      url: `/sessions/${stored.id}/summary?token=${tokenOf(stored.id)}`,
    });
    expect(summary.statusCode).toBe(404);
    expect(summary.json<{ error: string }>().error).toBe("summary_not_found");
    const noSummary = await app.inject({
      method: "GET",
      url: `/sessions/${unknown}/summary?token=${tokenOf(unknown)}`,
    });
    expect(noSummary.statusCode).toBe(404);
    expect(noSummary.json<{ error: string }>().error).toBe("not_found");

    for (const route of RECORD_ROUTES) {
      const target = route(rec.id);
      const res = await app.inject({ method: "GET", url: `${target}?token=${tokenOf(rec.id)}` });
      expect(res.statusCode).toBe(200);
      expect(new Uint8Array(res.rawPayload)).toStrictEqual(rec.bytes.get(target));
      const none = await app.inject({ method: "GET", url: `${route(unknown)}?token=${tokenOf(unknown)}` });
      expect(none.statusCode).toBe(404);
      expect(none.json()).toStrictEqual({ error: "not_found", message: "Call record not found" });
    }
  });

  it("checks the token of /record/:file before the file name", async () => {
    const dir = await tempDir();
    const { app } = await startTokenApp(dir);
    const rec = await writeRecordFiles(dir);
    assert401(await app.inject({ method: "GET", url: `/sessions/${rec.id}/record/other.wav` }));
    assert401(await app.inject({ method: "GET", url: `/sessions/${rec.id}/record/other.wav?token=abc` }));
    const res = await app.inject({
      method: "GET",
      url: `/sessions/${rec.id}/record/other.wav?token=${tokenOf(rec.id)}`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: string }>().error).toBe("not_found");
  });

  it("accepts a read after the connect life and refuses it after the data life (default 86 400 000 ms)", async () => {
    const clock = new VirtualClock();
    const dir = await tempDir();
    const { app, wsUrl } = await startTokenApp(dir, { clock });
    const stored = await storeSession(app, wsUrl);
    const rec = await writeRecordFiles(dir);
    const sessionUrl = `/sessions/${stored.id}?token=${stored.token ?? ""}`;
    const recordUrl = `/sessions/${rec.id}/record?token=${tokenOf(rec.id)}`;
    expect((await app.inject({ method: "GET", url: sessionUrl })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: recordUrl })).statusCode).toBe(200);
    clock.advance(60_000);
    expect((await app.inject({ method: "GET", url: sessionUrl })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: recordUrl })).statusCode).toBe(200);
    clock.advance(86_400_000 - 60_000 + 1);
    assert401(await app.inject({ method: "GET", url: sessionUrl }));
    assert401(await app.inject({ method: "GET", url: recordUrl }));
  });

  it("with no secret, gives the result of today at each route and no 401", async () => {
    const dir = await tempDir();
    const { app, wsUrl } = await startApp(dir);
    const stored = await storeSession(app, wsUrl);
    expect(stored.token).toBeUndefined();
    const rec = await writeRecordFiles(dir);
    const unknown = randomUUID();
    const queries = (id: string) => [undefined, "token=abc", `token=${tokenOf(id, OTHER_SECRET)}`];

    for (const query of queries(stored.id)) {
      const session = await app.inject({ method: "GET", url: urlOf(`/sessions/${stored.id}`, query) });
      expect(session.statusCode).toBe(200);
      expect(session.json<{ session: { id: string } }>().session.id).toBe(stored.id);
      const summary = await app.inject({ method: "GET", url: urlOf(`/sessions/${stored.id}/summary`, query) });
      expect(summary.statusCode).toBe(404);
      expect(summary.json<{ error: string }>().error).toBe("summary_not_found");
    }
    for (const query of queries(unknown)) {
      for (const route of ALL_ROUTES) {
        const res = await app.inject({ method: "GET", url: urlOf(route(unknown), query) });
        expect(res.statusCode).toBe(404);
        expect(res.json<{ error: string }>().error).toBe("not_found");
      }
    }
    for (const query of queries(rec.id)) {
      for (const route of RECORD_ROUTES) {
        const target = route(rec.id);
        const res = await app.inject({ method: "GET", url: urlOf(target, query) });
        expect(res.statusCode).toBe(200);
        expect(new Uint8Array(res.rawPayload)).toStrictEqual(rec.bytes.get(target));
      }
      const other = await app.inject({ method: "GET", url: urlOf(`/sessions/${rec.id}/record/other.wav`, query) });
      expect(other.statusCode).toBe(404);
    }
  });

  it("writes no log line with the secret or a token of an accepted or a refused request", async () => {
    const lines: string[] = [];
    const { app, wsUrl } = await startTokenApp(await tempDir(), {
      logger: {
        level: "info",
        stream: {
          write: (line: string) => {
            lines.push(line);
          },
        },
      },
    });
    const stored = await storeSession(app, wsUrl);
    const valid = stored.token ?? "";
    const changed = lastChanged(valid);
    expect((await app.inject({ method: "GET", url: `/sessions/${stored.id}?token=${valid}` })).statusCode).toBe(200);
    assert401(await app.inject({ method: "GET", url: `/sessions/${stored.id}?token=${changed}` }));

    const signatures = [valid, changed].map((token) => token.split(".").at(-1) ?? "");
    for (const signature of signatures) {
      expect(signature).toHaveLength(43);
    }
    for (const part of [SECRET, valid, changed, ...signatures]) {
      expect(lines.filter((line) => line.includes(part))).toStrictEqual([]);
    }
    const incoming = lines
      .map((line) => JSON.parse(line) as LogLine)
      .filter(
        (line) =>
          line.msg === "incoming request" && line.req?.url === `/sessions/${stored.id}?token=[redacted]`,
      );
    expect(incoming).toHaveLength(2);
  });
});

describe("registerCallRecordRoutes and the option isTokenValid", () => {
  const apps: FastifyInstance[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      await app.close();
    }
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function recordApp(isTokenValid?: (sessionId: string, token: unknown) => boolean) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "worker-s5-routes-"));
    dirs.push(dir);
    const app = Fastify({ logger: false });
    apps.push(app);
    registerCallRecordRoutes(app, isTokenValid === undefined ? { dir } : { dir, isTokenValid });
    await app.ready();
    const id = randomUUID();
    await writeFile(path.join(dir, `${id}.json`), "{}\n");
    await writeFile(path.join(dir, `${id}.mic.wav`), "RIFF");
    await writeFile(path.join(dir, `${id}.agent.wav`), "RIFF");
    return { app, id };
  }

  it("with no isTokenValid, has no token check", async () => {
    const { app, id } = await recordApp();
    for (const route of RECORD_ROUTES) {
      for (const query of [undefined, "token=abc"]) {
        expect((await app.inject({ method: "GET", url: urlOf(route(id), query) })).statusCode).toBe(200);
      }
    }
  });

  it("gives the ID of the path and the raw token to isTokenValid, and sends 401 when it gives false", async () => {
    const calls: Array<readonly [string, unknown]> = [];
    const { app, id } = await recordApp((sessionId, token) => {
      calls.push([sessionId, token]);
      return token === "good";
    });
    for (const route of RECORD_ROUTES) {
      expect((await app.inject({ method: "GET", url: `${route(id)}?token=good` })).statusCode).toBe(200);
      assert401(await app.inject({ method: "GET", url: route(id) }));
      assert401(await app.inject({ method: "GET", url: `${route(id)}?token=good&token=good` }));
    }
    expect(calls).toHaveLength(9);
    for (const [sessionId] of calls) {
      expect(sessionId).toBe(id);
    }
    expect(calls.slice(0, 3).map(([, token]) => token)).toStrictEqual(["good", undefined, ["good", "good"]]);
  });

  it("does not call isTokenValid for a malformed ID", async () => {
    const isTokenValid = vi.fn(() => false);
    const { app } = await recordApp(isTokenValid);
    for (const route of RECORD_ROUTES) {
      const res = await app.inject({ method: "GET", url: `${route("not-a-uuid")}?token=x` });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toStrictEqual(BAD_ID_BODY);
    }
    expect(isTokenValid).not.toHaveBeenCalled();
  });
});
