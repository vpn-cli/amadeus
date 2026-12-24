import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { buildApp } from "../app.js";

const SECRET_VALUE = "abc123XYZ-tok";
const UUID = "00000000-0000-4000-8000-000000000000";

interface LogLine {
  readonly msg?: unknown;
  readonly path?: unknown;
  readonly req?: {
    readonly method?: unknown;
    readonly url?: unknown;
    readonly host?: unknown;
    readonly remoteAddress?: unknown;
  };
}

describe("verify S3: no logged URL has the value of the query parameter token", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];
  let savedSecret: string | undefined;

  beforeEach(() => {
    savedSecret = process.env.SESSION_TOKEN_SECRET;
    delete process.env.SESSION_TOKEN_SECRET;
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
    if (savedSecret === undefined) {
      delete process.env.SESSION_TOKEN_SECRET;
    } else {
      process.env.SESSION_TOKEN_SECRET = savedSecret;
    }
  });

  async function makeApp(lines: string[]): Promise<FastifyInstance> {
    const app = await buildApp({
      logger: {
        level: "info",
        stream: {
          write: (line: string) => {
            lines.push(line);
          },
        },
      },
      webClientDir: null,
      voiceMode: "echo",
    });
    apps.push(app);
    return app;
  }

  const parse = (lines: readonly string[]): LogLine[] => lines.map((line) => JSON.parse(line) as LogLine);

  it("verify S3: line 1, incoming request, shows the URL with [redacted]", async () => {
    const lines: string[] = [];
    const app = await makeApp(lines);
    const res = await app.inject({ method: "GET", url: `/sessions/${UUID}?token=${SECRET_VALUE}` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found", message: "Session not found" });

    const incoming = parse(lines).filter((l) => l.msg === "incoming request");
    expect(incoming).toHaveLength(1);
    const req = incoming[0]?.req;
    expect(req?.method).toBe("GET");
    expect(req?.url).toBe(`/sessions/${UUID}?token=[redacted]`);
    expect(typeof req?.host).toBe("string");
    expect(typeof req?.remoteAddress).toBe("string");
    expect(lines.filter((line) => line.includes(SECRET_VALUE))).toEqual([]);
  });

  it("verify S3: line 2, route not found, shows the URL with [redacted] and the 404 body does not change", async () => {
    const lines: string[] = [];
    const app = await makeApp(lines);
    const res = await app.inject({ method: "GET", url: `/nope?token=${SECRET_VALUE}` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toStrictEqual({
      message: `Route GET:/nope?token=${SECRET_VALUE} not found`,
      error: "Not Found",
      statusCode: 404,
    });
    const notFound = parse(lines).filter((l) => l.msg === "Route GET:/nope?token=[redacted] not found");
    expect(notFound).toHaveLength(1);
    expect(lines.filter((line) => line.includes(SECRET_VALUE))).toEqual([]);
  });

  it("verify S3: line 3, a WebSocket upgrade of a path with no WebSocket handler, shows the path with [redacted]", async () => {
    const lines: string[] = [];
    const app = await makeApp(lines);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const wsUrl = baseUrl.replace(/^http/i, "ws");
    const ws = new WebSocket(`${wsUrl}/healthz?token=${SECRET_VALUE}`);
    sockets.push(ws);
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("close", () => resolve());
      ws.once("error", (err) => reject(err));
    });
    expect(opened).toBe(true);
    const msg = "closed incoming websocket connection for path with no websocket handler";
    await vi.waitFor(
      () => {
        expect(parse(lines).some((l) => l.msg === msg)).toBe(true);
      },
      { timeout: 5_000, interval: 10 },
    );
    const closed = parse(lines).filter((l) => l.msg === msg);
    expect(closed).toHaveLength(1);
    expect(closed[0]?.path).toBe("/healthz?token=[redacted]");
    expect(lines.filter((line) => line.includes(SECRET_VALUE))).toEqual([]);
  });

  it("verify S3: a URL with no parameter token is logged as it is", async () => {
    const lines: string[] = [];
    const app = await makeApp(lines);
    const res = await app.inject({ method: "GET", url: "/healthz?a=1" });
    expect(res.statusCode).toBe(200);
    const incoming = parse(lines).filter((l) => l.msg === "incoming request");
    expect(incoming).toHaveLength(1);
    expect(incoming[0]?.req?.url).toBe("/healthz?a=1");
  });
});
