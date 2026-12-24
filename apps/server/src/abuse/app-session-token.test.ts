import { Buffer } from "node:buffer";
import type { ClientRequest, IncomingMessage } from "node:http";
import { CreateSessionResponseSchema } from "@amadeus/protocol";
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
  "ALLOWED_ORIGINS",
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
  "TRUSTED_PROXY_HOPS",
] as const;

const SECRET = "worker-S4-secret-of-the-session-token-abcdef";
const OTHER_SECRET = "worker-S4-a-different-secret-of-the-token-xyz";
const START_WALL_MS = 1_700_000_000_000;
const DEMO = "https://demo.example.com";
const EVIL = "https://evil.example";
const TOKEN_BODY = refusalBody(REFUSALS.invalid_session_token);
const ORIGIN_BODY = refusalBody(REFUSALS.origin_not_allowed);
const RATE_BODY = refusalBody(REFUSALS.rate_limited);

const FAKE_AGENT_OPTIONS: AgentHandlerOptions = {
  createAdapters: ({ scheduler }) => ({
    vadAdapter: new FakeVadAdapter({ labels: [] }),
    sttAdapter: new FakeSttAdapter({ scheduler, defaultText: "Hello." }),
    llmAdapters: [new FakeLlmAdapter({ scheduler })],
    ttsAdapter: new FakeTtsAdapter({ scheduler }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
  }),
};

interface WsJsonEvent {
  readonly type: string;
  readonly session_id?: string;
  readonly code?: string;
  readonly recoverable?: boolean;
}

type UpgradeResult =
  | {
      readonly kind: "open";
      readonly ws: WebSocket;
      readonly events: WsJsonEvent[];
      readonly closed: Promise<number>;
    }
  | {
      readonly kind: "refused";
      readonly ws: WebSocket;
      readonly status: number;
      readonly contentType: string | undefined;
      readonly body: string;
      readonly opened: boolean;
    };

interface Session {
  readonly id: string;
  readonly token: string;
  readonly expiresAt: number;
}

interface LogLine {
  readonly msg?: unknown;
  readonly ttl_ms?: unknown;
  readonly req?: { readonly url?: unknown };
}

/** Changes the last character of a token, so the signature is wrong. */
function withChangedLastCharacter(token: string): string {
  const last = token.slice(-1);
  return `${token.slice(0, -1)}${last === "x" ? "y" : "x"}`;
}

describe("session token at POST /sessions and at the /ws/voice upgrade", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];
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
    // Put each variable back to its first value.
    for (const [name, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    savedEnv.clear();
  });

  async function makeApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
    const app = await buildApp({
      logger: false,
      voiceMode: "echo",
      webClientDir: null,
      ...options,
    });
    apps.push(app);
    return app;
  }

  function makeTokenApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
    return makeApp({
      sessionToken: { secret: SECRET },
      clock: new VirtualClock(),
      config: { sessionConnectTtlMs: 60_000 },
      ...options,
    });
  }

  async function listen(app: FastifyInstance): Promise<string> {
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    return baseUrl.replace(/^http/i, "ws");
  }

  function postSession(app: FastifyInstance, origin?: string): Promise<LightMyRequestResponse> {
    return app.inject({
      method: "POST",
      url: "/sessions",
      headers: origin !== undefined ? { origin } : {},
    });
  }

  async function createSession(app: FastifyInstance, origin?: string): Promise<Session> {
    const res = await postSession(app, origin);
    expect(res.statusCode).toBe(201);
    const body = res.json<{ session_id: string; token: string; token_expires_at: number }>();
    expect(Object.keys(body).sort()).toEqual(["session_id", "token", "token_expires_at"]);
    return { id: body.session_id, token: body.token, expiresAt: body.token_expires_at };
  }

  function voicePath(sessionId: string | undefined, token?: string): string {
    const params: string[] = [];
    if (sessionId !== undefined) params.push(`session_id=${encodeURIComponent(sessionId)}`);
    if (token !== undefined) params.push(`token=${token}`);
    return params.length === 0 ? "/ws/voice" : `/ws/voice?${params.join("&")}`;
  }

  function attemptUpgrade(wsUrl: string, target: string, origin?: string): Promise<UpgradeResult> {
    return new Promise<UpgradeResult>((resolve, reject) => {
      const ws = new WebSocket(
        `${wsUrl}${target}`,
        origin !== undefined ? { headers: { origin } } : {},
      );
      sockets.push(ws);
      const events: WsJsonEvent[] = [];
      let opened = false;
      const closed = new Promise<number>((resolveClose) => {
        ws.once("close", (code: number) => resolveClose(code));
      });
      let settled = false;
      ws.on("message", (data: RawData, isBinary: boolean) => {
        if (!isBinary) {
          events.push(JSON.parse(rawDataToUtf8(data)) as WsJsonEvent);
        }
      });
      ws.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      ws.once("open", () => {
        opened = true;
        if (!settled) {
          settled = true;
          resolve({ kind: "open", ws, events, closed });
        }
      });
      ws.on("unexpected-response", (_req: ClientRequest, res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (!settled) {
            settled = true;
            resolve({
              kind: "refused",
              ws,
              status: res.statusCode ?? 0,
              contentType: res.headers["content-type"],
              body: Buffer.concat(chunks).toString("utf8"),
              opened,
            });
          }
        });
      });
    });
  }

  function expectRefused(
    result: UpgradeResult,
    status: number,
    body: { error: string; message: string },
  ): void {
    if (result.kind !== "refused") {
      throw new Error("the upgrade opened, but a refusal was expected");
    }
    expect(result.status).toBe(status);
    expect(String(result.contentType)).toMatch(/^application\/json/);
    expect(JSON.parse(result.body)).toStrictEqual(body);
    expect(result.opened).toBe(false);
    expect(result.ws.readyState).not.toBe(WebSocket.OPEN);
  }

  async function expectSessionReady(result: UpgradeResult, sessionId: string): Promise<void> {
    if (result.kind !== "open") {
      throw new Error(`the upgrade was refused with ${result.status}: ${result.body}`);
    }
    result.ws.send(
      JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }),
    );
    await vi.waitFor(
      () => {
        expect(result.events.some((e) => e.type === "session_ready")).toBe(true);
      },
      { timeout: 5_000, interval: 10 },
    );
    expect(result.events.find((e) => e.type === "session_ready")?.session_id).toBe(sessionId);
  }

  function captureLogger(lines: string[]): NonNullable<BuildAppOptions["logger"]> {
    return {
      level: "info",
      stream: {
        write: (line: string) => {
          lines.push(line);
        },
      },
    };
  }

  describe("server start", () => {
    it("rejects a secret of 31 characters in the option", async () => {
      await expect(
        buildApp({ logger: false, webClientDir: null, sessionToken: { secret: "x".repeat(31) } }),
      ).rejects.toThrow(/SESSION_TOKEN_SECRET/);
    });

    it("rejects a variable of 31 characters, and the message does not have the value", async () => {
      const value = "q".repeat(31);
      process.env.SESSION_TOKEN_SECRET = value;
      const result = buildApp({ logger: false, webClientDir: null });
      await expect(result).rejects.toThrow(/SESSION_TOKEN_SECRET/);
      await result.catch((err: unknown) => {
        expect(String(err)).not.toContain(value);
      });
    });

    it("starts with a variable of 32 characters and gives a token at POST /sessions", async () => {
      process.env.SESSION_TOKEN_SECRET = "z".repeat(32);
      const app = await makeApp();
      const res = await postSession(app);
      expect(res.statusCode).toBe(201);
      expect(typeof res.json<{ token?: unknown }>().token).toBe("string");
    });

    it("lets the option replace the variable: secret null turns the token off", async () => {
      process.env.SESSION_TOKEN_SECRET = "z".repeat(40);
      const app = await makeApp({ sessionToken: { secret: null } });
      const res = await postSession(app);
      expect(res.statusCode).toBe(201);
      expect(Object.keys(res.json<Record<string, unknown>>())).toEqual(["session_id"]);
    });

    it("reads the variable when the option has no field secret", async () => {
      process.env.SESSION_TOKEN_SECRET = "z".repeat(40);
      const app = await makeApp({ sessionToken: {} });
      const res = await postSession(app);
      expect(typeof res.json<{ token?: unknown }>().token).toBe("string");
    });

    it("keeps the token off for an empty variable and for a variable of spaces only", async () => {
      for (const value of ["", "   "]) {
        process.env.SESSION_TOKEN_SECRET = value;
        const app = await makeApp();
        const res = await postSession(app);
        expect(Object.keys(res.json<Record<string, unknown>>())).toEqual(["session_id"]);
      }
    });
  });

  describe("token off", () => {
    it("keeps POST /sessions, each upgrade and the log as today", async () => {
      const lines: string[] = [];
      const app = await makeApp({ logger: captureLogger(lines) });
      const wsUrl = await listen(app);

      const first = await postSession(app);
      expect(first.statusCode).toBe(201);
      const body = first.json<{ session_id: string }>();
      expect(Object.keys(body)).toEqual(["session_id"]);
      await expectSessionReady(await attemptUpgrade(wsUrl, voicePath(body.session_id)), body.session_id);

      const second = (await postSession(app)).json<{ session_id: string }>();
      await expectSessionReady(
        await attemptUpgrade(wsUrl, voicePath(second.session_id, "not-a-token")),
        second.session_id,
      );

      const noId = await attemptUpgrade(wsUrl, "/ws/voice");
      if (noId.kind !== "open") {
        throw new Error("the upgrade with no session_id was refused");
      }
      expect(await noId.closed).toBe(1008);
      expect(noId.events[0]).toMatchObject({
        type: "error",
        code: "unknown_session",
        recoverable: false,
      });

      const msgs = lines.map((line) => (JSON.parse(line) as LogLine).msg);
      expect(msgs).not.toContain("session_token_on");
    });
  });

  describe("token on: POST /sessions", () => {
    it("gives session_id, token and token_expires_at at the wall time plus the connect life", async () => {
      const app = await makeTokenApp();
      const res = await postSession(app);
      expect(res.statusCode).toBe(201);
      const body = res.json<{ session_id: string; token: string; token_expires_at: number }>();
      expect(Object.keys(body).sort()).toEqual(["session_id", "token", "token_expires_at"]);
      expect(CreateSessionResponseSchema.parse(body)).toEqual(body);
      expect(body.token_expires_at).toBe(START_WALL_MS + 60_000);
      expect(body.token).toBe(
        createSessionToken({
          secret: SECRET,
          sessionId: body.session_id,
          expiresAtMs: body.token_expires_at,
        }),
      );
      expect(body.token.length).toBeLessThanOrEqual(512);
      expect(body.token).toMatch(/^[A-Za-z0-9._-]+$/);
    });

    it("uses the configured connect life", async () => {
      const app = await makeTokenApp({ config: { sessionConnectTtlMs: 5_000 } });
      const body = (await postSession(app)).json<{ token_expires_at: number }>();
      expect(body.token_expires_at).toBe(START_WALL_MS + 5_000);
    });

    it("gives a different token to each session", async () => {
      const app = await makeTokenApp();
      const a = await createSession(app);
      const b = await createSession(app);
      expect(a.id).not.toBe(b.id);
      expect(a.token).not.toBe(b.token);
    });
  });

  describe("token on: accepted upgrade", () => {
    it("opens with the token of POST /sessions in agent mode with the fake adapters", async () => {
      const app = await makeTokenApp({ voiceMode: "agent", agentOptions: FAKE_AGENT_OPTIONS });
      const wsUrl = await listen(app);
      const s = await createSession(app);
      await expectSessionReady(await attemptUpgrade(wsUrl, voicePath(s.id, s.token)), s.id);
    });

    it("opens with a token that the test makes: the server stores no token", async () => {
      const clock = new VirtualClock();
      const app = await makeTokenApp({ clock });
      const wsUrl = await listen(app);
      const s = await createSession(app);
      const own = createSessionToken({
        secret: SECRET,
        sessionId: s.id,
        expiresAtMs: clock.wallNow() + 1,
      });
      expect(own).not.toBe(s.token);
      await expectSessionReady(await attemptUpgrade(wsUrl, voicePath(s.id, own)), s.id);
    });
  });

  describe("token on: refused upgrade", () => {
    it("gives HTTP 401 invalid_session_token and no WebSocket for each bad query", async () => {
      const app = await makeTokenApp();
      const wsUrl = await listen(app);
      const a = await createSession(app);
      const b = await createSession(app);
      const otherSecret = createSessionToken({
        secret: OTHER_SECRET,
        sessionId: a.id,
        expiresAtMs: a.expiresAt,
      });
      const cases: ReadonlyArray<readonly [string, string]> = [
        ["no token", voicePath(a.id)],
        ["empty token", voicePath(a.id, "")],
        ["short text", voicePath(a.id, "abc")],
        ["513 characters", voicePath(a.id, "t".repeat(513))],
        ["changed last character", voicePath(a.id, withChangedLastCharacter(a.token))],
        ["token of a different session", voicePath(a.id, b.token)],
        ["token of a different secret", voicePath(a.id, otherSecret)],
        ["2 token parameters", `${voicePath(a.id, a.token)}&token=${a.token}`],
        ["no session_id and a valid token", voicePath(undefined, a.token)],
        ["no session_id and no token", voicePath(undefined)],
      ];
      for (const [name, target] of cases) {
        const result = await attemptUpgrade(wsUrl, target);
        expect(result.kind, name).toBe("refused");
        expectRefused(result, 401, TOKEN_BODY);
      }
    });

    it("gives the 401 to app.inject of GET /ws/voice with no token", async () => {
      const app = await makeTokenApp();
      const s = await createSession(app);
      const res = await app.inject({ method: "GET", url: voicePath(s.id) });
      expect(res.statusCode).toBe(401);
      expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
      expect(JSON.parse(res.body)).toStrictEqual(TOKEN_BODY);
      expect(res.headers["www-authenticate"]).toBeUndefined();
    });

    it("does not use the session: the correct token opens after a 401", async () => {
      const app = await makeTokenApp();
      const wsUrl = await listen(app);
      const s = await createSession(app);
      expectRefused(
        await attemptUpgrade(wsUrl, voicePath(s.id, withChangedLastCharacter(s.token))),
        401,
        TOKEN_BODY,
      );
      await expectSessionReady(await attemptUpgrade(wsUrl, voicePath(s.id, s.token)), s.id);
    });
  });

  describe("token on: life of the token on the fake clock", () => {
    it("accepts the token 1 ms before token_expires_at and refuses it at token_expires_at", async () => {
      const clock = new VirtualClock();
      const app = await makeTokenApp({ clock });
      const wsUrl = await listen(app);
      const a = await createSession(app);
      const b = await createSession(app);
      expect(a.expiresAt).toBe(b.expiresAt);
      clock.advance(59_999);
      await expectSessionReady(await attemptUpgrade(wsUrl, voicePath(a.id, a.token)), a.id);
      clock.advance(1);
      expect(clock.wallNow()).toBe(b.expiresAt);
      expect(
        checkSessionToken({ secret: SECRET, sessionId: b.id, token: b.token, nowMs: clock.wallNow() }),
      ).toEqual({ ok: false, reason: "expired" });
      expectRefused(await attemptUpgrade(wsUrl, voicePath(b.id, b.token)), 401, TOKEN_BODY);
    });
  });

  describe("token on: sequence of the checks", () => {
    it("does the origin check before the token check", async () => {
      const app = await makeTokenApp({ abuse: { allowedOrigins: [DEMO] } });
      const wsUrl = await listen(app);
      const s = await createSession(app, DEMO);
      expectRefused(await attemptUpgrade(wsUrl, voicePath(s.id), EVIL), 403, ORIGIN_BODY);
      expectRefused(await attemptUpgrade(wsUrl, voicePath(s.id), DEMO), 401, TOKEN_BODY);
      await expectSessionReady(await attemptUpgrade(wsUrl, voicePath(s.id, s.token), DEMO), s.id);
    });

    it("does the rate limit before the token check", async () => {
      const app = await makeTokenApp({ abuse: { rateLimitPerMinute: 1 } });
      const wsUrl = await listen(app);
      const s = await createSession(app);
      expectRefused(await attemptUpgrade(wsUrl, voicePath(s.id)), 429, RATE_BODY);
    });

    it("counts a 401 for the rate limit", async () => {
      const app = await makeTokenApp({ abuse: { rateLimitPerMinute: 3 } });
      const wsUrl = await listen(app);
      const s = await createSession(app);
      expectRefused(await attemptUpgrade(wsUrl, voicePath(s.id)), 401, TOKEN_BODY);
      expectRefused(await attemptUpgrade(wsUrl, voicePath(s.id, "abc")), 401, TOKEN_BODY);
      expectRefused(await attemptUpgrade(wsUrl, voicePath(s.id, s.token)), 429, RATE_BODY);
    });
  });

  describe("token on: log lines", () => {
    it("logs no secret and no token, logs the URL with [redacted], and logs session_token_on", async () => {
      const lines: string[] = [];
      const app = await makeTokenApp({ logger: captureLogger(lines) });
      const wsUrl = await listen(app);
      const s = await createSession(app);
      const changed = withChangedLastCharacter(s.token);
      const accepted = await attemptUpgrade(wsUrl, voicePath(s.id, s.token));
      expect(accepted.kind).toBe("open");
      expectRefused(await attemptUpgrade(wsUrl, voicePath(s.id, changed)), 401, TOKEN_BODY);

      const signatures = [s.token, changed].map((token) => token.split(".")[2] ?? "");
      for (const signature of signatures) {
        expect(signature).toHaveLength(43);
      }
      for (const part of [SECRET, s.token, changed, ...signatures]) {
        expect(lines.filter((line) => line.includes(part))).toEqual([]);
      }
      const parsed = lines.map((line) => JSON.parse(line) as LogLine);
      const incoming = parsed.filter(
        (l) =>
          l.msg === "incoming request" &&
          l.req?.url === `/ws/voice?session_id=${s.id}&token=[redacted]`,
      );
      expect(incoming).toHaveLength(2);
      const on = parsed.filter((l) => l.msg === "session_token_on");
      expect(on).toHaveLength(1);
      expect(on[0]?.ttl_ms).toBe(60_000);
    });
  });
});
