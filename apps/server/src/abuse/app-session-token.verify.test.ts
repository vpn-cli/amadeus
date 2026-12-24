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
import { createSessionToken } from "./session-token.js";

const ENV_NAMES = [
  "SESSION_TOKEN_SECRET",
  "ALLOWED_ORIGINS",
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
  "TRUSTED_PROXY_HOPS",
] as const;

const SECRET = "verify-S4-secret-of-the-session-token-0123";
const OTHER_SECRET = "verify-S4-other-secret-of-the-token-98765";
const DEMO = "https://demo.example.com";
const EVIL = "https://evil.example";
const TOKEN_BODY = {
  error: "invalid_session_token",
  message: "The session token is absent or not valid.",
};
const ORIGIN_BODY = { error: "origin_not_allowed", message: "This origin is not allowed." };
const RATE_BODY = {
  error: "rate_limited",
  message: "Too many requests from this address. Try again later.",
};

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
    };

interface Created {
  readonly id: string;
  readonly token: string;
  readonly expiresAt: number;
}

interface LogLine {
  readonly msg?: unknown;
  readonly ttl_ms?: unknown;
  readonly req?: { readonly url?: unknown };
}

const changeLast = (token: string): string =>
  `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;

describe("verify S4: the session token at POST /sessions and at the upgrade of /ws/voice", () => {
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
    const app = await buildApp({ logger: false, voiceMode: "echo", webClientDir: null, ...options });
    apps.push(app);
    return app;
  }

  function tokenApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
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

  function post(app: FastifyInstance, origin?: string): Promise<LightMyRequestResponse> {
    return app.inject({
      method: "POST",
      url: "/sessions",
      headers: origin !== undefined ? { origin } : {},
    });
  }

  async function create(app: FastifyInstance, origin?: string): Promise<Created> {
    const res = await post(app, origin);
    expect(res.statusCode).toBe(201);
    const body = res.json<{ session_id: string; token: string; token_expires_at: number }>();
    expect(Object.keys(body).sort()).toEqual(["session_id", "token", "token_expires_at"]);
    return { id: body.session_id, token: body.token, expiresAt: body.token_expires_at };
  }

  const voice = (id: string | undefined, token?: string): string => {
    const params: string[] = [];
    if (id !== undefined) params.push(`session_id=${encodeURIComponent(id)}`);
    if (token !== undefined) params.push(`token=${token}`);
    return params.length === 0 ? "/ws/voice" : `/ws/voice?${params.join("&")}`;
  };

  function attemptUpgrade(wsUrl: string, target: string, origin?: string): Promise<UpgradeResult> {
    return new Promise<UpgradeResult>((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}${target}`, origin !== undefined ? { headers: { origin } } : {});
      sockets.push(ws);
      const events: WsJsonEvent[] = [];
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
    expect(result.kind).toBe("refused");
    if (result.kind !== "refused") {
      throw new Error("the upgrade opened");
    }
    expect(result.status).toBe(status);
    expect(String(result.contentType)).toMatch(/^application\/json/);
    expect(JSON.parse(result.body)).toStrictEqual(body);
    expect(result.ws.readyState).not.toBe(WebSocket.OPEN);
  }

  async function expectSessionReady(result: UpgradeResult, sessionId: string): Promise<void> {
    expect(result.kind).toBe("open");
    if (result.kind !== "open") {
      throw new Error(`the upgrade was refused with ${result.status}: ${result.body}`);
    }
    result.ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await vi.waitFor(
      () => {
        expect(result.events.some((e) => e.type === "session_ready")).toBe(true);
      },
      { timeout: 5_000, interval: 10 },
    );
    expect(result.events.find((e) => e.type === "session_ready")?.session_id).toBe(sessionId);
  }

  function capture(lines: string[]): NonNullable<BuildAppOptions["logger"]> {
    return {
      level: "info",
      stream: {
        write: (line: string) => {
          lines.push(line);
        },
      },
    };
  }

  it("verify S4: a secret of 31 characters stops the start, as an option and as the variable", async () => {
    await expect(buildApp({ logger: false, sessionToken: { secret: "x".repeat(31) } })).rejects.toThrow();
    process.env.SESSION_TOKEN_SECRET = "x".repeat(31);
    await expect(buildApp({ logger: false })).rejects.toThrow(/SESSION_TOKEN_SECRET/);
  });

  it("verify S4: a variable of 32 characters turns the token on", async () => {
    process.env.SESSION_TOKEN_SECRET = "y".repeat(32);
    const app = await makeApp();
    const res = await post(app);
    expect(res.statusCode).toBe(201);
    expect(typeof res.json<{ token?: unknown }>().token).toBe("string");
  });

  it("verify S4: with no secret, POST /sessions and the upgrades are as today", async () => {
    const lines: string[] = [];
    const app = await makeApp({ logger: capture(lines) });
    const wsUrl = await listen(app);

    const first = await post(app);
    expect(first.statusCode).toBe(201);
    const body = first.json<{ session_id: string }>();
    expect(Object.keys(body)).toEqual(["session_id"]);
    await expectSessionReady(await attemptUpgrade(wsUrl, voice(body.session_id)), body.session_id);

    const second = (await post(app)).json<{ session_id: string }>();
    await expectSessionReady(
      await attemptUpgrade(wsUrl, voice(second.session_id, "not-a-token")),
      second.session_id,
    );

    const noId = await attemptUpgrade(wsUrl, "/ws/voice");
    expect(noId.kind).toBe("open");
    if (noId.kind !== "open") {
      throw new Error("the upgrade with no session_id was refused");
    }
    expect(await noId.closed).toBe(1008);
    expect(noId.events[0]).toMatchObject({ type: "error", code: "unknown_session", recoverable: false });

    const msgs = lines.map((line) => (JSON.parse(line) as LogLine).msg);
    expect(msgs).not.toContain("session_token_on");
  });

  it("verify S4: with a secret, POST /sessions gives session_id, token and token_expires_at", async () => {
    const app = await tokenApp();
    const res = await post(app);
    expect(res.statusCode).toBe(201);
    const body = res.json<{ session_id: string; token: string; token_expires_at: number }>();
    expect(Object.keys(body).sort()).toEqual(["session_id", "token", "token_expires_at"]);
    expect(CreateSessionResponseSchema.parse(body)).toEqual(body);
    expect(body.token_expires_at).toBe(1_700_000_060_000);
    expect(body.token).toBe(
      createSessionToken({ secret: SECRET, sessionId: body.session_id, expiresAtMs: body.token_expires_at }),
    );
    expect(body.token.length).toBeLessThanOrEqual(512);

    const short = await tokenApp({ config: { sessionConnectTtlMs: 5_000 } });
    const shortBody = (await post(short)).json<{ token_expires_at: number }>();
    expect(shortBody.token_expires_at).toBe(1_700_000_005_000);
  });

  it("verify S4: the token of POST /sessions opens the upgrade in agent mode with the fake adapters", async () => {
    const app = await tokenApp({ voiceMode: "agent", agentOptions: FAKE_AGENT_OPTIONS });
    const wsUrl = await listen(app);
    const s = await create(app);
    await expectSessionReady(await attemptUpgrade(wsUrl, voice(s.id, s.token)), s.id);
  });

  it("verify S4: a token that the test makes with the same secret also opens the upgrade", async () => {
    const clock = new VirtualClock();
    const app = await tokenApp({ clock });
    const wsUrl = await listen(app);
    const s = await create(app);
    const own = createSessionToken({ secret: SECRET, sessionId: s.id, expiresAtMs: clock.wallNow() + 1_000 });
    expect(own).not.toBe(s.token);
    await expectSessionReady(await attemptUpgrade(wsUrl, voice(s.id, own)), s.id);
  });

  it("verify S4: each refused upgrade gets HTTP 401 invalid_session_token and no WebSocket", async () => {
    const app = await tokenApp();
    const wsUrl = await listen(app);
    const a = await create(app);
    const b = await create(app);
    const otherSecret = createSessionToken({
      secret: OTHER_SECRET,
      sessionId: a.id,
      expiresAtMs: a.expiresAt,
    });
    const targets = [
      voice(a.id),
      voice(a.id, ""),
      voice(a.id, "abc"),
      voice(a.id, "a".repeat(513)),
      voice(a.id, changeLast(a.token)),
      voice(a.id, b.token),
      voice(a.id, otherSecret),
      `${voice(a.id, a.token)}&token=${a.token}`,
      voice(undefined, a.token),
      voice(undefined),
    ];
    for (const target of targets) {
      expectRefused(await attemptUpgrade(wsUrl, target), 401, TOKEN_BODY);
    }
  });

  it("verify S4: the life of the token ends at token_expires_at on the fake clock", async () => {
    const clock = new VirtualClock();
    const app = await tokenApp({ clock });
    const wsUrl = await listen(app);
    const a = await create(app);
    const b = await create(app);
    clock.advance(59_999);
    await expectSessionReady(await attemptUpgrade(wsUrl, voice(a.id, a.token)), a.id);
    clock.advance(1);
    expectRefused(await attemptUpgrade(wsUrl, voice(b.id, b.token)), 401, TOKEN_BODY);
  });

  it("verify S4: the origin check comes before the token check", async () => {
    const app = await tokenApp({ abuse: { allowedOrigins: [DEMO] } });
    const wsUrl = await listen(app);
    const s = await create(app, DEMO);
    expectRefused(await attemptUpgrade(wsUrl, voice(s.id), EVIL), 403, ORIGIN_BODY);
    expectRefused(await attemptUpgrade(wsUrl, voice(s.id), DEMO), 401, TOKEN_BODY);
  });

  it("verify S4: the rate limit comes before the token check, and a 401 counts for the rate limit", async () => {
    const one = await tokenApp({ abuse: { rateLimitPerMinute: 1 } });
    const oneUrl = await listen(one);
    const s1 = await create(one);
    expectRefused(await attemptUpgrade(oneUrl, voice(s1.id)), 429, RATE_BODY);

    const three = await tokenApp({ abuse: { rateLimitPerMinute: 3 } });
    const threeUrl = await listen(three);
    const s3 = await create(three);
    expectRefused(await attemptUpgrade(threeUrl, voice(s3.id)), 401, TOKEN_BODY);
    expectRefused(await attemptUpgrade(threeUrl, voice(s3.id, "abc")), 401, TOKEN_BODY);
    expectRefused(await attemptUpgrade(threeUrl, voice(s3.id, s3.token)), 429, RATE_BODY);
  });

  it("verify S4: a refused upgrade does not use the session", async () => {
    const app = await tokenApp();
    const wsUrl = await listen(app);
    const s = await create(app);
    expectRefused(await attemptUpgrade(wsUrl, voice(s.id, changeLast(s.token))), 401, TOKEN_BODY);
    await expectSessionReady(await attemptUpgrade(wsUrl, voice(s.id, s.token)), s.id);
  });

  it("verify S4: app.inject of GET /ws/voice with no token gives the 401", async () => {
    const app = await tokenApp();
    const s = await create(app);
    const res = await app.inject({ method: "GET", url: voice(s.id) });
    expect(res.statusCode).toBe(401);
    expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
    expect(JSON.parse(res.body)).toStrictEqual(TOKEN_BODY);
  });

  it("verify S4: no log line has the secret or a token, and the URL is logged with [redacted]", async () => {
    const lines: string[] = [];
    const app = await tokenApp({ logger: capture(lines) });
    const wsUrl = await listen(app);
    const s = await create(app);
    const changed = changeLast(s.token);
    const accepted = await attemptUpgrade(wsUrl, voice(s.id, s.token));
    expect(accepted.kind).toBe("open");
    expectRefused(await attemptUpgrade(wsUrl, voice(s.id, changed)), 401, TOKEN_BODY);

    const parts = [SECRET, s.token, changed, s.token.split(".")[2] ?? "", changed.split(".")[2] ?? ""];
    for (const part of parts) {
      expect(part.length).toBeGreaterThanOrEqual(16);
      expect(lines.filter((line) => line.includes(part))).toEqual([]);
    }
    const parsed = lines.map((line) => JSON.parse(line) as LogLine);
    const incoming = parsed.filter(
      (l) => l.msg === "incoming request" && l.req?.url === `/ws/voice?session_id=${s.id}&token=[redacted]`,
    );
    expect(incoming).toHaveLength(2);
    const on = parsed.filter((l) => l.msg === "session_token_on");
    expect(on).toHaveLength(1);
    expect(on[0]?.ttl_ms).toBe(60_000);
  });
});
