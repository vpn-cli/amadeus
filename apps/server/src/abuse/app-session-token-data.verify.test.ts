import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

const SECRET = "verify-S5-secret-of-the-session-token-4567";
const OTHER_SECRET = "verify-S5-other-secret-of-the-token-31337";
const EXPIRES = 1_700_000_060_000;
const TOKEN_BODY = {
  error: "invalid_session_token",
  message: "The session token is absent or not valid.",
};
const BAD_ID_BODY = { error: "bad_request", message: "Malformed session id" };

const ROUTES: ReadonlyArray<readonly [string, (id: string) => string]> = [
  ["GET /sessions/:id", (id) => `/sessions/${id}`],
  ["GET /sessions/:id/summary", (id) => `/sessions/${id}/summary`],
  ["GET /sessions/:id/record", (id) => `/sessions/${id}/record`],
  ["GET /sessions/:id/record/mic.wav", (id) => `/sessions/${id}/record/mic.wav`],
  ["GET /sessions/:id/record/agent.wav", (id) => `/sessions/${id}/record/agent.wav`],
];
const RECORD_ROUTES = ROUTES.slice(2);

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

interface RecordFiles {
  readonly id: string;
  readonly files: Readonly<Record<string, Uint8Array>>;
}

const tokenFor = (sessionId: string, secret = SECRET): string =>
  createSessionToken({ secret, sessionId, expiresAtMs: EXPIRES });

const changeLast = (token: string): string =>
  `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;

const withQuery = (target: string, query: string | undefined): string =>
  query === undefined ? target : `${target}?${query}`;

function shape(res: LightMyRequestResponse) {
  return {
    status: res.statusCode,
    contentType: String(res.headers["content-type"]),
    headerNames: Object.keys(res.headers)
      .map((name) => name.toLowerCase())
      .filter((name) => name !== "date" && name !== "connection" && name !== "keep-alive")
      .sort(),
    body: res.body,
  };
}

function expect401(res: LightMyRequestResponse): void {
  expect(res.statusCode).toBe(401);
  expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
  expect(JSON.parse(res.body)).toStrictEqual(TOKEN_BODY);
}

describe("verify S5: the session token at the 5 routes that return call data", () => {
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

  async function recordDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "verify-s5-token-"));
    dirs.push(dir);
    return dir;
  }

  async function writeRecord(dir: string): Promise<RecordFiles> {
    const id = randomUUID();
    const json = new TextEncoder().encode(`${JSON.stringify({ version: 1, session_id: id })}\n`);
    const mic = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4, 5]);
    const agent = new Uint8Array([82, 73, 70, 70, 9, 8, 7, 6]);
    await writeFile(path.join(dir, `${id}.json`), json);
    await writeFile(path.join(dir, `${id}.mic.wav`), mic);
    await writeFile(path.join(dir, `${id}.agent.wav`), agent);
    return {
      id,
      files: {
        [`/sessions/${id}/record`]: json,
        [`/sessions/${id}/record/mic.wav`]: mic,
        [`/sessions/${id}/record/agent.wav`]: agent,
      },
    };
  }

  async function makeApp(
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

  function tokenApp(dir: string, options: BuildAppOptions = {}) {
    return makeApp(dir, {
      sessionToken: { secret: SECRET },
      clock: new VirtualClock(),
      config: { sessionConnectTtlMs: 60_000 },
      ...options,
    });
  }

  /** Makes a session with POST /sessions and stores it with a call: session_start, session_ready, end_call. */
  async function storeCall(app: FastifyInstance, wsUrl: string): Promise<{ id: string; token?: string }> {
    const res = await app.inject({ method: "POST", url: "/sessions" });
    expect(res.statusCode).toBe(201);
    const body = res.json<{ session_id: string; token?: string }>();
    const query = `session_id=${encodeURIComponent(body.session_id)}${
      body.token === undefined ? "" : `&token=${body.token}`
    }`;
    const ws = new WebSocket(`${wsUrl}/ws/voice?${query}`);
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
      ws.once("unexpected-response", () => reject(new Error("the upgrade was refused")));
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
    return body.token === undefined ? { id: body.session_id } : { id: body.session_id, token: body.token };
  }

  it("verify S5: an ID that is not a UUID gives 400 before the token check", async () => {
    const { app } = await tokenApp(await recordDir());
    for (const [, route] of ROUTES) {
      for (const query of [undefined, `token=${tokenFor("not-a-uuid")}`]) {
        const res = await app.inject({ method: "GET", url: withQuery(route("not-a-uuid"), query) });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toStrictEqual(BAD_ID_BODY);
      }
    }
  });

  it("verify S5: each token that is not valid gives 401 invalid_session_token at each route", async () => {
    const dir = await recordDir();
    const { app } = await tokenApp(dir);
    const rec = await writeRecord(dir);
    const valid = tokenFor(rec.id);
    const queries = [
      undefined,
      "token=",
      "token=abc",
      `token=${changeLast(valid)}`,
      `token=${tokenFor(randomUUID())}`,
      `token=${tokenFor(rec.id, OTHER_SECRET)}`,
      `token=${valid}&token=${valid}`,
    ];
    for (const [, route] of ROUTES) {
      for (const query of queries) {
        expect401(await app.inject({ method: "GET", url: withQuery(route(rec.id), query) }));
      }
    }
  });

  it("verify S5: a 401 does not show if a session or a record exists", async () => {
    const dir = await recordDir();
    const { app, wsUrl } = await tokenApp(dir);
    const stored = await storeCall(app, wsUrl);
    const rec = await writeRecord(dir);
    const unknown = randomUUID();
    for (const [, route] of ROUTES.slice(0, 2)) {
      const a = await app.inject({ method: "GET", url: route(stored.id) });
      const b = await app.inject({ method: "GET", url: route(unknown) });
      expect401(a);
      expect(shape(a)).toEqual(shape(b));
    }
    for (const [, route] of RECORD_ROUTES) {
      const a = await app.inject({ method: "GET", url: route(rec.id) });
      const b = await app.inject({ method: "GET", url: route(unknown) });
      expect401(a);
      expect(shape(a)).toEqual(shape(b));
    }
  });

  it("verify S5: a valid token gives the result of today", async () => {
    const dir = await recordDir();
    const { app, wsUrl } = await tokenApp(dir);
    const stored = await storeCall(app, wsUrl);
    expect(stored.token).toBe(tokenFor(stored.id));
    const rec = await writeRecord(dir);
    const unknown = randomUUID();

    const session = await app.inject({ method: "GET", url: `/sessions/${stored.id}?token=${tokenFor(stored.id)}` });
    expect(session.statusCode).toBe(200);
    expect(session.json<{ session: { id: string } }>().session.id).toBe(stored.id);
    const noSession = await app.inject({ method: "GET", url: `/sessions/${unknown}?token=${tokenFor(unknown)}` });
    expect(noSession.statusCode).toBe(404);
    expect(noSession.json<{ error: string }>().error).toBe("not_found");

    const summary = await app.inject({
      method: "GET",
      url: `/sessions/${stored.id}/summary?token=${tokenFor(stored.id)}`,
    });
    expect(summary.statusCode).toBe(404);
    expect(summary.json<{ error: string }>().error).toBe("summary_not_found");
    const noSummary = await app.inject({
      method: "GET",
      url: `/sessions/${unknown}/summary?token=${tokenFor(unknown)}`,
    });
    expect(noSummary.statusCode).toBe(404);
    expect(noSummary.json<{ error: string }>().error).toBe("not_found");

    for (const [, route] of RECORD_ROUTES) {
      const target = route(rec.id);
      const res = await app.inject({ method: "GET", url: `${target}?token=${tokenFor(rec.id)}` });
      expect(res.statusCode).toBe(200);
      expect(new Uint8Array(res.rawPayload)).toEqual(rec.files[target]);
      const none = await app.inject({ method: "GET", url: `${route(unknown)}?token=${tokenFor(unknown)}` });
      expect(none.statusCode).toBe(404);
      expect(none.json<{ error: string }>().error).toBe("not_found");
    }
  });

  it("verify S5: the token check of a record file comes before the check of the file name", async () => {
    const dir = await recordDir();
    const { app } = await tokenApp(dir);
    const rec = await writeRecord(dir);
    expect401(await app.inject({ method: "GET", url: `/sessions/${rec.id}/record/other.wav` }));
    const res = await app.inject({
      method: "GET",
      url: `/sessions/${rec.id}/record/other.wav?token=${tokenFor(rec.id)}`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: string }>().error).toBe("not_found");
  });

  it("verify S5: a read is possible only in the data life of the token", async () => {
    const clock = new VirtualClock();
    const { app, wsUrl } = await tokenApp(await recordDir(), { clock });
    const stored = await storeCall(app, wsUrl);
    const url = `/sessions/${stored.id}?token=${stored.token ?? ""}`;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
    clock.advance(60_000);
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
    clock.advance(86_400_000 - 60_000 + 1);
    expect401(await app.inject({ method: "GET", url }));
  });

  it("verify S5: with no secret, each route gives the result of today and no 401", async () => {
    const dir = await recordDir();
    const { app, wsUrl } = await makeApp(dir);
    const stored = await storeCall(app, wsUrl);
    expect(stored.token).toBeUndefined();
    const rec = await writeRecord(dir);
    const unknown = randomUUID();
    const variants = (id: string) => [undefined, "token=abc", `token=${tokenFor(id, OTHER_SECRET)}`];

    for (const query of variants(stored.id)) {
      const session = await app.inject({ method: "GET", url: withQuery(`/sessions/${stored.id}`, query) });
      expect(session.statusCode).toBe(200);
      expect(session.json<{ session: { id: string } }>().session.id).toBe(stored.id);
      const summary = await app.inject({ method: "GET", url: withQuery(`/sessions/${stored.id}/summary`, query) });
      expect(summary.statusCode).toBe(404);
      expect(summary.json<{ error: string }>().error).toBe("summary_not_found");
    }
    for (const query of variants(unknown)) {
      for (const [, route] of ROUTES) {
        const res = await app.inject({ method: "GET", url: withQuery(route(unknown), query) });
        expect(res.statusCode).toBe(404);
        expect(res.json<{ error: string }>().error).toBe("not_found");
      }
    }
    for (const query of variants(rec.id)) {
      for (const [, route] of RECORD_ROUTES) {
        const target = route(rec.id);
        const res = await app.inject({ method: "GET", url: withQuery(target, query) });
        expect(res.statusCode).toBe(200);
        expect(new Uint8Array(res.rawPayload)).toEqual(rec.files[target]);
      }
    }
  });

  it("verify S5: no log line has the secret or a token of a data request", async () => {
    const lines: string[] = [];
    const { app, wsUrl } = await tokenApp(await recordDir(), {
      logger: {
        level: "info",
        stream: {
          write: (line: string) => {
            lines.push(line);
          },
        },
      },
    });
    const stored = await storeCall(app, wsUrl);
    const valid = stored.token ?? "";
    const changed = changeLast(valid);
    expect((await app.inject({ method: "GET", url: `/sessions/${stored.id}?token=${valid}` })).statusCode).toBe(200);
    expect401(await app.inject({ method: "GET", url: `/sessions/${stored.id}?token=${changed}` }));

    const parts = [SECRET, valid, changed, valid.split(".")[2] ?? "", changed.split(".")[2] ?? ""];
    for (const part of parts) {
      expect(part.length).toBeGreaterThanOrEqual(16);
      expect(lines.filter((line) => line.includes(part))).toEqual([]);
    }
    const incoming = lines
      .map((line) => JSON.parse(line) as LogLine)
      .filter((l) => l.msg === "incoming request" && l.req?.url === `/sessions/${stored.id}?token=[redacted]`);
    expect(incoming).toHaveLength(2);
  });
});
