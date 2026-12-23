import { Buffer } from "node:buffer";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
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
  | {
      readonly kind: "open";
      readonly ws: WebSocket;
      readonly events: WsJsonEvent[];
    }
  | {
      readonly kind: "refused";
      readonly ws: WebSocket;
      readonly status: number;
      readonly contentType: string | undefined;
      readonly retryAfter: string | undefined;
      readonly body: string;
    };

describe("verify S4: origin check and rate limit at POST /sessions and /ws/voice", () => {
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
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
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

  function post(
    app: FastifyInstance,
    options: PostOptions = {},
  ): Promise<LightMyRequestResponse> {
    const headers: Record<string, string> = {};
    if (options.origin !== undefined) {
      headers.origin = options.origin;
    }
    if (options.forwardedFor !== undefined) {
      headers["x-forwarded-for"] = options.forwardedFor;
    }
    return app.inject({
      method: "POST",
      url: "/sessions",
      headers,
      ...(options.remoteAddress !== undefined
        ? { remoteAddress: options.remoteAddress }
        : {}),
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

  function attemptUpgrade(
    wsUrl: string,
    sessionId: string,
    origin?: string,
  ): Promise<UpgradeResult> {
    return new Promise<UpgradeResult>((resolve, reject) => {
      const ws = new WebSocket(
        `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
        origin !== undefined ? { headers: { origin } } : {},
      );
      sockets.push(ws);
      const events: WsJsonEvent[] = [];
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
          resolve({ kind: "open", ws, events });
        }
      });
      ws.on("unexpected-response", (_req: ClientRequest, res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (!settled) {
            settled = true;
            const retryAfter = res.headers["retry-after"];
            resolve({
              kind: "refused",
              ws,
              status: res.statusCode ?? 0,
              contentType: res.headers["content-type"],
              retryAfter: typeof retryAfter === "string" ? retryAfter : undefined,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          }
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
    if (result.kind !== "refused") {
      throw new Error("the upgrade opened");
    }
    expect(result.status).toBe(status);
    expect(String(result.contentType)).toMatch(/^application\/json/);
    expect(JSON.parse(result.body)).toStrictEqual(body);
    expect(result.ws.readyState).not.toBe(WebSocket.OPEN);
    return result;
  }

  async function expectSessionReady(
    result: UpgradeResult,
    sessionId: string,
  ): Promise<void> {
    expect(result.kind).toBe("open");
    if (result.kind !== "open") {
      throw new Error(`the upgrade was refused with ${result.status}`);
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
    const ready = result.events.find((e) => e.type === "session_ready");
    expect(ready?.session_id).toBe(sessionId);
  }

  it("verify S4: REFUSALS holds the 4 fixed refusals", () => {
    expect(REFUSALS.origin_not_allowed).toEqual({
      status: 403,
      error: "origin_not_allowed",
      message: "This origin is not allowed.",
    });
    expect(REFUSALS.rate_limited).toEqual({
      status: 429,
      error: "rate_limited",
      message: "Too many requests from this address. Try again later.",
    });
    expect(REFUSALS.too_many_sessions).toEqual({
      status: 503,
      error: "too_many_sessions",
      message: "All call slots are in use. Try again later.",
    });
    expect(REFUSALS.daily_limit_reached).toEqual({
      status: 503,
      error: "daily_limit_reached",
      message: "The daily call limit is reached. Try again after 00:00 UTC.",
    });
  });

  it("verify S4: POST /sessions gets 201 for an allowed Origin and 403 for a wrong or absent Origin", async () => {
    const app = await makeApp({ abuse: { allowedOrigins: [DEMO] } });

    expectCreated(await post(app, { origin: DEMO }));
    expectRefusal(await post(app, { origin: EVIL }), 403, ORIGIN_BODY);
    expectRefusal(await post(app), 403, ORIGIN_BODY);
  });

  it("verify S4: the /ws/voice upgrade gets HTTP 403 for a wrong or absent Origin, and the same session then opens with an allowed Origin", async () => {
    const app = await makeApp({ abuse: { allowedOrigins: [DEMO] } });
    const wsUrl = await listen(app);
    const sessionId = expectCreated(await post(app, { origin: DEMO }));

    expectRefusedUpgrade(await attemptUpgrade(wsUrl, sessionId, EVIL), 403, ORIGIN_BODY);
    expectRefusedUpgrade(await attemptUpgrade(wsUrl, sessionId), 403, ORIGIN_BODY);

    await expectSessionReady(await attemptUpgrade(wsUrl, sessionId, DEMO), sessionId);
  });

  it("verify S4: the rate limit refuses request 3 of 2 with retry-after and starts a new window after 60000 ms", async () => {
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
  });

  it("verify S4: each address has its own count", async () => {
    const app = await makeApp({ clock: new VirtualClock(), abuse: { rateLimitPerMinute: 2 } });

    expectCreated(await post(app));
    expectCreated(await post(app));
    expectCreated(await post(app, { remoteAddress: "198.51.100.1" }));
    expectRefusal(await post(app), 429, RATE_BODY);
  });

  it("verify S4: a POST and an opened upgrade share one count, then POST gets 429", async () => {
    const app = await makeApp({ clock: new VirtualClock(), abuse: { rateLimitPerMinute: 2 } });
    const wsUrl = await listen(app);

    const sessionId = expectCreated(await post(app));
    await expectSessionReady(await attemptUpgrade(wsUrl, sessionId), sessionId);
    expectRefusal(await post(app), 429, RATE_BODY);
  });

  it("verify S4: after 2 POST the upgrade gets HTTP 429, and the same session opens in the next window", async () => {
    const clock = new VirtualClock();
    const app = await makeApp({ clock, abuse: { rateLimitPerMinute: 2 } });
    const wsUrl = await listen(app);

    expectCreated(await post(app));
    const sessionId = expectCreated(await post(app));
    const refused = expectRefusedUpgrade(
      await attemptUpgrade(wsUrl, sessionId),
      429,
      RATE_BODY,
    );
    expect(refused.retryAfter).toBe("60");

    clock.advance(60_000);
    await expectSessionReady(await attemptUpgrade(wsUrl, sessionId), sessionId);
  });

  it("verify S4: X-Forwarded-For gives the address only with trustedProxyHops", async () => {
    const withProxy = await makeApp({
      clock: new VirtualClock(),
      abuse: { rateLimitPerMinute: 1, trustedProxyHops: 1 },
    });
    expectCreated(await post(withProxy, { forwardedFor: "203.0.113.7" }));
    expectRefusal(await post(withProxy, { forwardedFor: "203.0.113.7" }), 429, RATE_BODY);
    expectCreated(await post(withProxy, { forwardedFor: "203.0.113.8" }));

    const noProxy = await makeApp({
      clock: new VirtualClock(),
      abuse: { rateLimitPerMinute: 1 },
    });
    expectCreated(
      await post(noProxy, { remoteAddress: "198.51.100.20", forwardedFor: "203.0.113.7" }),
    );
    expectRefusal(
      await post(noProxy, { remoteAddress: "198.51.100.20", forwardedFor: "203.0.113.8" }),
      429,
      RATE_BODY,
    );
  });

  it("verify S4: GET /healthz and GET /readyz get 200 with each limit set", async () => {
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
    for (let i = 0; i < 2; i += 1) {
      const headers = { origin: EVIL };
      expect((await app.inject({ method: "GET", url: "/healthz", headers })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/readyz", headers })).statusCode).toBe(200);
    }
  });

  it("verify S4: with no abuse option and no abuse variable, 20 POST with a wrong Origin get 201", async () => {
    const app = await buildApp({ logger: false });
    apps.push(app);
    for (let i = 0; i < 20; i += 1) {
      expectCreated(await post(app, { origin: EVIL }));
    }
  });

  it("verify S4: with no abuse option, an upgrade with a wrong Origin and one with no Origin open", async () => {
    const app = await makeApp();
    const wsUrl = await listen(app);
    const first = expectCreated(await post(app, { origin: EVIL }));
    const second = expectCreated(await post(app));
    await expectSessionReady(await attemptUpgrade(wsUrl, first, EVIL), first);
    await expectSessionReady(await attemptUpgrade(wsUrl, second), second);
  });

  it("verify S4: buildApp reads the abuse variables from process.env at each call", async () => {
    process.env.ALLOWED_ORIGINS = DEMO;
    process.env.RATE_LIMIT_PER_MINUTE = "1";
    const app = await makeApp({ clock: new VirtualClock() });

    expectRefusal(await post(app, { origin: EVIL }), 403, ORIGIN_BODY);
    expectCreated(await post(app, { origin: DEMO }));
    expectRefusal(await post(app, { origin: DEMO }), 429, RATE_BODY);

    const overridden = await makeApp({
      clock: new VirtualClock(),
      abuse: { allowedOrigins: null, rateLimitPerMinute: null },
    });
    expectCreated(await post(overridden, { origin: EVIL }));
    expectCreated(await post(overridden, { origin: EVIL }));
  });

  it("verify S4: empty abuse variables turn each limit off", async () => {
    for (const name of ABUSE_ENV_NAMES) {
      process.env[name] = "";
    }
    const app = await makeApp();
    for (let i = 0; i < 5; i += 1) {
      expectCreated(await post(app, { origin: EVIL }));
    }
    expectCreated(await post(app));
  });
});
