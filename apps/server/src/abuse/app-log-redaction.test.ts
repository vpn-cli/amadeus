import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { AgentHandlerOptions } from "../agent/handler.js";
import { buildApp, type BuildAppOptions } from "../app.js";

/** The value of the query parameter token in each request of this file. No log line may show it. */
const TOKEN_VALUE = "tok-Value_987.zyx";
const UUID = "00000000-0000-4000-8000-000000000000";
const WS_NO_HANDLER_MSG = "closed incoming websocket connection for path with no websocket handler";
const REQ_KEYS = ["method", "url", "version", "host", "remoteAddress", "remotePort"];
const ENV_NAMES = [
  "SESSION_TOKEN_SECRET",
  "ALLOWED_ORIGINS",
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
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

interface LogLine {
  readonly msg?: unknown;
  readonly path?: unknown;
  readonly custom?: unknown;
  readonly req?: Record<string, unknown>;
}

type SerializerMap = Record<string, (value: unknown) => unknown>;

describe("log redaction of the query parameter token in buildApp", () => {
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
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    savedEnv.clear();
  });

  async function makeApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
    const app = await buildApp({
      webClientDir: null,
      voiceMode: "echo",
      agentOptions: FAKE_AGENT_OPTIONS,
      ...options,
    });
    apps.push(app);
    return app;
  }

  async function makeCapturedApp(lines: string[], extra: BuildAppOptions = {}): Promise<FastifyInstance> {
    return makeApp({
      logger: {
        level: "info",
        stream: {
          write: (line: string) => {
            lines.push(line);
          },
        },
      },
      ...extra,
    });
  }

  const parse = (lines: readonly string[]): LogLine[] => lines.map((line) => JSON.parse(line) as LogLine);
  const withValue = (lines: readonly string[]): string[] => lines.filter((line) => line.includes(TOKEN_VALUE));

  /** Waits for the open and the close of a ws client. Returns true when the socket opened. */
  async function openAndClose(url: string, closeAfterOpen: boolean): Promise<boolean> {
    const ws = new WebSocket(url);
    sockets.push(ws);
    let opened = false;
    ws.on("open", () => {
      opened = true;
      if (closeAfterOpen) ws.close();
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("close", () => resolve());
      ws.once("error", (err) => reject(err));
    });
    return opened;
  }

  it("redacts req.url of the line incoming request and keeps the 404 body of GET /sessions/:id", async () => {
    const lines: string[] = [];
    const app = await makeCapturedApp(lines);
    const res = await app.inject({ method: "GET", url: `/sessions/${UUID}?a=1&token=${TOKEN_VALUE}` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toStrictEqual({ error: "not_found", message: "Session not found" });

    const incoming = parse(lines).filter((l) => l.msg === "incoming request");
    expect(incoming).toHaveLength(1);
    const req = incoming[0]?.req ?? {};
    expect(req.method).toBe("GET");
    expect(req.url).toBe(`/sessions/${UUID}?a=1&token=[redacted]`);
    expect(typeof req.host).toBe("string");
    expect(typeof req.remoteAddress).toBe("string");
    for (const key of Object.keys(req)) expect(REQ_KEYS).toContain(key);
    expect(withValue(lines)).toEqual([]);
  });

  it("keeps the field version of the req object from the header accept-version", async () => {
    const lines: string[] = [];
    const app = await makeCapturedApp(lines);
    await app.inject({
      method: "GET",
      url: `/healthz?token=${TOKEN_VALUE}`,
      headers: { "accept-version": "2.1.0" },
    });
    const req = parse(lines).find((l) => l.msg === "incoming request")?.req ?? {};
    expect(req.version).toBe("2.1.0");
    expect(req.url).toBe("/healthz?token=[redacted]");
  });

  it("adds or removes no log line: a request with a token gives the same messages as a request with no token", async () => {
    const withToken: string[] = [];
    const appA = await makeCapturedApp(withToken);
    await appA.inject({ method: "GET", url: `/healthz?token=${TOKEN_VALUE}` });
    await appA.inject({ method: "GET", url: `/nope?token=${TOKEN_VALUE}` });

    const noToken: string[] = [];
    const appB = await makeCapturedApp(noToken);
    await appB.inject({ method: "GET", url: "/healthz?x=1" });
    await appB.inject({ method: "GET", url: "/nope?x=1" });

    const messages = (lines: readonly string[]): unknown[] =>
      parse(lines).map((l) => (typeof l.msg === "string" ? l.msg.replace(/\?.*? not found$/, "? not found") : l.msg));
    expect(messages(withToken)).toEqual(messages(noToken));
    expect(withToken).toHaveLength(noToken.length);
    expect(withValue(withToken)).toEqual([]);
  });

  it("redacts the line Route <METHOD>:<url> not found and keeps the 404 body of Fastify", async () => {
    const lines: string[] = [];
    const app = await makeCapturedApp(lines);
    const res = await app.inject({ method: "DELETE", url: `/missing/path?token=${TOKEN_VALUE}&b=2` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toStrictEqual({
      message: `Route DELETE:/missing/path?token=${TOKEN_VALUE}&b=2 not found`,
      error: "Not Found",
      statusCode: 404,
    });
    const notFound = parse(lines).filter((l) => l.msg === "Route DELETE:/missing/path?token=[redacted]&b=2 not found");
    expect(notFound).toHaveLength(1);
    expect(withValue(lines)).toEqual([]);
  });

  it("redacts the URL of POST /sessions and keeps its 201 response", async () => {
    const lines: string[] = [];
    const app = await makeCapturedApp(lines);
    const res = await app.inject({ method: "POST", url: `/sessions?token=${TOKEN_VALUE}`, payload: {} });
    expect(res.statusCode).toBe(201);
    expect(Object.keys(res.json() as object)).toEqual(["session_id"]);
    const incoming = parse(lines).filter((l) => l.msg === "incoming request");
    expect(incoming.map((l) => l.req?.url)).toEqual(["/sessions?token=[redacted]"]);
    expect(withValue(lines)).toEqual([]);
  });

  it("redacts the path of the @fastify/websocket line for a path with no WebSocket handler", async () => {
    const lines: string[] = [];
    const app = await makeCapturedApp(lines);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const opened = await openAndClose(`${baseUrl.replace(/^http/i, "ws")}/readyz?token=${TOKEN_VALUE}`, false);
    expect(opened).toBe(true);
    await vi.waitFor(
      () => {
        expect(parse(lines).some((l) => l.msg === WS_NO_HANDLER_MSG)).toBe(true);
      },
      { timeout: 5_000, interval: 10 },
    );
    const closed = parse(lines).filter((l) => l.msg === WS_NO_HANDLER_MSG);
    expect(closed.map((l) => l.path)).toEqual(["/readyz?token=[redacted]"]);
    const incoming = parse(lines).filter((l) => l.msg === "incoming request");
    expect(incoming.map((l) => l.req?.url)).toEqual(["/readyz?token=[redacted]"]);
    expect(withValue(lines)).toEqual([]);
  });

  it("redacts the URL of a /ws/voice upgrade that has a session_id and a token", async () => {
    const lines: string[] = [];
    const app = await makeCapturedApp(lines);
    const created = await app.inject({ method: "POST", url: "/sessions", payload: { mode: "echo" } });
    const sessionId = (created.json() as { session_id: string }).session_id;
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const wsUrl = `${baseUrl.replace(/^http/i, "ws")}/ws/voice?session_id=${sessionId}&token=${TOKEN_VALUE}`;
    const opened = await openAndClose(wsUrl, true);
    expect(opened).toBe(true);
    const upgrade = parse(lines).filter(
      (l) => l.msg === "incoming request" && typeof l.req?.url === "string" && l.req.url.startsWith("/ws/voice"),
    );
    expect(upgrade.map((l) => l.req?.url)).toEqual([`/ws/voice?session_id=${sessionId}&token=[redacted]`]);
    expect(withValue(lines)).toEqual([]);
  });

  it("logs a URL with no parameter token as it is", async () => {
    const lines: string[] = [];
    const app = await makeCapturedApp(lines);
    const res = await app.inject({ method: "GET", url: "/healthz?a=1&mytoken=keep" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({ ok: true });
    const incoming = parse(lines).filter((l) => l.msg === "incoming request");
    expect(incoming.map((l) => l.req?.url)).toEqual(["/healthz?a=1&mytoken=keep"]);
  });

  it("keeps the other serializers of a logger object", async () => {
    const lines: string[] = [];
    const app = await makeCapturedApp(lines, {
      logger: {
        level: "info",
        serializers: { custom: (value: unknown) => `custom:${String(value)}` },
        stream: {
          write: (line: string) => {
            lines.push(line);
          },
        },
      },
    });
    app.log.info({ custom: 7 }, "custom line");
    await app.inject({ method: "GET", url: `/healthz?token=${TOKEN_VALUE}` });
    expect(parse(lines).find((l) => l.msg === "custom line")?.custom).toBe("custom:7");
    expect(parse(lines).find((l) => l.msg === "incoming request")?.req?.url).toBe("/healthz?token=[redacted]");
    expect(withValue(lines)).toEqual([]);
  });

  it("does not depend on SESSION_TOKEN_SECRET", async () => {
    process.env.SESSION_TOKEN_SECRET = "x".repeat(64);
    const lines: string[] = [];
    const app = await makeCapturedApp(lines);
    await app.inject({ method: "GET", url: `/nope?token=${TOKEN_VALUE}` });
    expect(parse(lines).some((l) => l.msg === "Route GET:/nope?token=[redacted] not found")).toBe(true);
    expect(withValue(lines)).toEqual([]);
  });

  it.each<[string, BuildAppOptions["logger"]]>([
    ["the default logger", undefined],
    ["logger true", true],
  ])("gives %s the req and path serializers that redact the token", async (_name, logger) => {
    const app = await makeApp(logger === undefined ? {} : { logger });
    const serializers = (app.log as unknown as Record<symbol, SerializerMap | undefined>)[
      Symbol.for("pino.serializers")
    ];
    expect(serializers?.path?.(`/a?token=${TOKEN_VALUE}`)).toBe("/a?token=[redacted]");
    const req = serializers?.req?.({
      method: "GET",
      url: `/a?b=1&token=${TOKEN_VALUE}`,
      headers: {},
      host: "localhost:80",
      ip: "127.0.0.1",
      socket: { remotePort: 4000 },
    });
    expect(req).toStrictEqual({
      method: "GET",
      url: "/a?b=1&token=[redacted]",
      host: "localhost:80",
      remoteAddress: "127.0.0.1",
      remotePort: 4000,
    });
  });

  it("builds an app with logger false and keeps its responses", async () => {
    const app = await makeApp({ logger: false });
    const res = await app.inject({ method: "GET", url: `/nope?token=${TOKEN_VALUE}` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toStrictEqual({
      message: `Route GET:/nope?token=${TOKEN_VALUE} not found`,
      error: "Not Found",
      statusCode: 404,
    });
  });
});
