import { Buffer } from "node:buffer";
import type { ClientRequest, IncomingMessage } from "node:http";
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
import { REFUSALS } from "./refusal.js";

const ABUSE_ENV_NAMES = [
  "ALLOWED_ORIGINS",
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
  "TRUSTED_PROXY_HOPS",
] as const;

const DEMO = "https://demo.example.com";
const EVIL = "https://evil.example";
const ORIGIN_BODY = {
  error: "origin_not_allowed",
  message: "This origin is not allowed.",
};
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

interface PostOptions {
  readonly origin?: string;
  readonly remoteAddress?: string;
  readonly forwardedFor?: string;
}

interface WsJsonEvent {
  readonly type: string;
  readonly session_id?: string;
}

type UpgradeResult =
  | { readonly kind: "open"; readonly ws: WebSocket; readonly events: WsJsonEvent[] }
  | {
      readonly kind: "refused";
      readonly ws: WebSocket;
      readonly status: number;
      readonly contentType: string | undefined;
      readonly retryAfter: string | undefined;
      readonly body: string;
      readonly opened: boolean;
    };

describe("abuse guard: origin check and rate limit at POST /sessions and /ws/voice", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of ABUSE_ENV_NAMES) {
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
    const app = await buildApp({ logger: false, voiceMode: "echo", ...options });
    apps.push(app);
    return app;
  }

  async function listen(app: FastifyInstance): Promise<string> {
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    return baseUrl.replace(/^http/i, "ws");
  }

  function post(app: FastifyInstance, options: PostOptions = {}): Promise<LightMyRequestResponse> {
    const headers: Record<string, string> = {};
    if (options.origin !== undefined) headers.origin = options.origin;
    if (options.forwardedFor !== undefined) headers["x-forwarded-for"] = options.forwardedFor;
    return app.inject({
      method: "POST",
      url: "/sessions",
      headers,
      ...(options.remoteAddress !== undefined ? { remoteAddress: options.remoteAddress } : {}),
    });
  }

  function expectCreated(res: LightMyRequestResponse): string {
    expect(res.statusCode).toBe(201);
    const body = res.json<{ session_id: unknown }>();
    expect(typeof body.session_id).toBe("string");
    return body.session_id as string;
  }

  function expectRefusal(
    res: LightMyRequestResponse,
    status: number,
    body: { error: string; message: string },
  ): void {
    expect(res.statusCode).toBe(status);
    expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
    expect(JSON.parse(res.body)).toStrictEqual(body);
  }

  function attemptUpgrade(wsUrl: string, sessionId: string, origin?: string): Promise<UpgradeResult> {
    return new Promise<UpgradeResult>((resolve, reject) => {
      const ws = new WebSocket(
        `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
        origin !== undefined ? { headers: { origin } } : {},
      );
      sockets.push(ws);
      const events: WsJsonEvent[] = [];
      let opened = false;
      let settled = false;
      ws.on("message", (data: RawData, isBinary: boolean) => {
        if (!isBinary) events.push(JSON.parse(rawDataToUtf8(data)) as WsJsonEvent);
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
          resolve({ kind: "open", ws, events });
        }
      });
      ws.on("unexpected-response", (_req: ClientRequest, res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const retryAfter = res.headers["retry-after"];
          resolve({
            kind: "refused",
            ws,
            status: res.statusCode ?? 0,
            contentType: res.headers["content-type"],
            retryAfter: typeof retryAfter === "string" ? retryAfter : undefined,
            body: Buffer.concat(chunks).toString("utf8"),
            opened,
          });
        });
      });
    });
  }

  function expectRefusedUpgrade(
    result: UpgradeResult,
    status: number,
    body: { error: string; message: string },
  ): Extract<UpgradeResult, { kind: "refused" }> {
    expect(result.kind).toBe("refused");
    if (result.kind !== "refused") throw new Error("the upgrade opened");
    expect(result.status).toBe(status);
    expect(String(result.contentType)).toMatch(/^application\/json/);
    expect(JSON.parse(result.body)).toStrictEqual(body);
    expect(result.opened).toBe(false);
    expect(result.ws.readyState).not.toBe(WebSocket.OPEN);
    return result;
  }

  async function expectSessionReady(result: UpgradeResult, sessionId: string): Promise<void> {
    expect(result.kind).toBe("open");
    if (result.kind !== "open") throw new Error(`the upgrade was refused with ${result.status}`);
    result.ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await vi.waitFor(
      () => {
        expect(result.events.some((e) => e.type === "session_ready")).toBe(true);
      },
      { timeout: 5_000, interval: 10 },
    );
    expect(result.events.find((e) => e.type === "session_ready")?.session_id).toBe(sessionId);
  }

  it("origin check: off by default", async () => {
    const app = await makeApp();
    const wsUrl = await listen(app);
    for (let i = 0; i < 20; i += 1) {
      expectCreated(await post(app, { origin: EVIL }));
    }
    const withWrongOrigin = expectCreated(await post(app, { origin: EVIL }));
    const withNoOrigin = expectCreated(await post(app));
    await expectSessionReady(await attemptUpgrade(wsUrl, withWrongOrigin, EVIL), withWrongOrigin);
    await expectSessionReady(await attemptUpgrade(wsUrl, withNoOrigin), withNoOrigin);
  });

  it("origin check: an Origin in the list gets 201 at POST /sessions", async () => {
    const app = await makeApp({ abuse: { allowedOrigins: [DEMO, "http://localhost:5173"] } });
    expectCreated(await post(app, { origin: DEMO }));
    expectCreated(await post(app, { origin: "http://localhost:5173" }));
  });

  it("origin check: a wrong Origin and an absent Origin get 403 origin_not_allowed at POST /sessions", async () => {
    const app = await makeApp({ abuse: { allowedOrigins: [DEMO] } });
    expect(REFUSALS.origin_not_allowed.status).toBe(403);
    expectRefusal(await post(app, { origin: EVIL }), 403, ORIGIN_BODY);
    expectRefusal(await post(app), 403, ORIGIN_BODY);
    // An origin that only shares a prefix with an allowed origin is refused.
    expectRefusal(await post(app, { origin: `${DEMO}.evil.example` }), 403, ORIGIN_BODY);
    // A refusal before the body parser: a bad JSON body still gets 403, not 400.
    const badBody = await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { origin: EVIL, "content-type": "application/json" },
      payload: "{not json",
    });
    expectRefusal(badBody, 403, ORIGIN_BODY);
  });

  it("origin check: a wrong Origin and an absent Origin get HTTP 403 at the /ws/voice upgrade", async () => {
    const app = await makeApp({ abuse: { allowedOrigins: [DEMO] } });
    const wsUrl = await listen(app);
    const sessionId = expectCreated(await post(app, { origin: DEMO }));
    expectRefusedUpgrade(await attemptUpgrade(wsUrl, sessionId, EVIL), 403, ORIGIN_BODY);
    expectRefusedUpgrade(await attemptUpgrade(wsUrl, sessionId), 403, ORIGIN_BODY);
    // A GET /ws/voice with no upgrade gets the same check.
    const plainGet = await app.inject({ method: "GET", url: "/ws/voice", headers: { origin: EVIL } });
    expectRefusal(plainGet, 403, ORIGIN_BODY);
  });

  it("origin check: an Origin in the list opens /ws/voice and gets session_ready with fake adapters", async () => {
    const app = await makeApp({
      voiceMode: "agent",
      agentOptions: FAKE_AGENT_OPTIONS,
      abuse: { allowedOrigins: [DEMO] },
    });
    const wsUrl = await listen(app);
    const sessionId = expectCreated(await post(app, { origin: DEMO }));
    // A refused upgrade does not use the session: the same session opens after it.
    expectRefusedUpgrade(await attemptUpgrade(wsUrl, sessionId, EVIL), 403, ORIGIN_BODY);
    await expectSessionReady(await attemptUpgrade(wsUrl, sessionId, DEMO), sessionId);
  });

  it("rate limit: off by default", async () => {
    const app = await makeApp({ clock: new VirtualClock() });
    for (let i = 0; i < 30; i += 1) {
      expectCreated(await post(app));
    }
  });

  it("rate limit: no refusal below the value and 429 rate_limited at the value", async () => {
    const app = await makeApp({ clock: new VirtualClock(), abuse: { rateLimitPerMinute: 2 } });
    expectCreated(await post(app));
    expectCreated(await post(app));
    const refused = await post(app);
    expectRefusal(refused, 429, RATE_BODY);
    expect(refused.headers["retry-after"]).toBe("60");
    // A refused request does not count, and the refusal stays in the window.
    expectRefusal(await post(app), 429, RATE_BODY);
  });

  it("rate limit: a new window starts after 60000 ms on the fake clock", async () => {
    const clock = new VirtualClock();
    const app = await makeApp({ clock, abuse: { rateLimitPerMinute: 2 } });
    expectCreated(await post(app));
    expectCreated(await post(app));
    const third = await post(app);
    expectRefusal(third, 429, RATE_BODY);
    expect(third.headers["retry-after"]).toBe("60");
    clock.advance(59_999);
    const fourth = await post(app);
    expectRefusal(fourth, 429, RATE_BODY);
    expect(fourth.headers["retry-after"]).toBe("1");
    clock.advance(1);
    expectCreated(await post(app));

    // The window starts at the first counted request, not at a refusal.
    clock.advance(10_000);
    expectCreated(await post(app));
    const late = await post(app);
    expectRefusal(late, 429, RATE_BODY);
    expect(late.headers["retry-after"]).toBe("50");
  });

  it("rate limit: POST /sessions and the /ws/voice upgrade share one count", async () => {
    const clock = new VirtualClock();
    const app = await makeApp({ clock, abuse: { rateLimitPerMinute: 2 } });
    const wsUrl = await listen(app);

    const first = expectCreated(await post(app));
    await expectSessionReady(await attemptUpgrade(wsUrl, first), first);
    expectRefusal(await post(app), 429, RATE_BODY);

    clock.advance(60_000);
    expectCreated(await post(app));
    const second = expectCreated(await post(app));
    const refused = expectRefusedUpgrade(await attemptUpgrade(wsUrl, second), 429, RATE_BODY);
    expect(refused.retryAfter).toBe("60");
  });

  it("rate limit: each address has its own count", async () => {
    const app = await makeApp({ clock: new VirtualClock(), abuse: { rateLimitPerMinute: 2 } });
    expectCreated(await post(app));
    expectCreated(await post(app));
    expectCreated(await post(app, { remoteAddress: "198.51.100.1" }));
    expectCreated(await post(app, { remoteAddress: "198.51.100.1" }));
    expectRefusal(await post(app), 429, RATE_BODY);
    expectRefusal(await post(app, { remoteAddress: "198.51.100.1" }), 429, RATE_BODY);
  });

  it("rate limit: X-Forwarded-For is used only with trustedProxyHops", async () => {
    const withProxy = await makeApp({
      clock: new VirtualClock(),
      abuse: { rateLimitPerMinute: 1, trustedProxyHops: 1 },
    });
    expectCreated(await post(withProxy, { forwardedFor: "203.0.113.7" }));
    expectRefusal(await post(withProxy, { forwardedFor: "203.0.113.7" }), 429, RATE_BODY);
    expectCreated(await post(withProxy, { forwardedFor: "203.0.113.8" }));

    const noProxy = await makeApp({ clock: new VirtualClock(), abuse: { rateLimitPerMinute: 1 } });
    expectCreated(await post(noProxy, { remoteAddress: "198.51.100.20", forwardedFor: "203.0.113.7" }));
    expectRefusal(
      await post(noProxy, { remoteAddress: "198.51.100.20", forwardedFor: "203.0.113.8" }),
      429,
      RATE_BODY,
    );
  });

  it("GET /healthz and GET /readyz have no limit", async () => {
    const app = await makeApp({
      clock: new VirtualClock(),
      abuse: {
        allowedOrigins: [DEMO],
        rateLimitPerMinute: 1,
        maxConcurrentSessions: 1,
        dailyCallLimit: 1,
      },
    });
    for (let i = 0; i < 5; i += 1) {
      expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
    }
    const headers = { origin: EVIL };
    expect((await app.inject({ method: "GET", url: "/healthz", headers })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/readyz", headers })).statusCode).toBe(200);
  });
});
