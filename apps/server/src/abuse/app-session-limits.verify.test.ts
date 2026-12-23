import { mkdtempSync, rmSync } from "node:fs";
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
import { buildApp, type BuildAppOptions } from "../app.js";
import { openDatabase } from "../db/client.js";
import { DailyCallRepository } from "../db/daily-call-repo.js";
import { VirtualClock } from "../runtime/clock.js";
import { rawDataToUtf8 } from "../ws/raw-data.js";

const ABUSE_ENV_NAMES = [
  "ALLOWED_ORIGINS",
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
  "TRUSTED_PROXY_HOPS",
] as const;

const DEMO = "https://demo.example.com";
const EVIL = "https://evil.example";
const TOO_MANY_BODY = {
  error: "too_many_sessions",
  message: "All call slots are in use. Try again later.",
};
const DAILY_BODY = {
  error: "daily_limit_reached",
  message: "The daily call limit is reached. Try again after 00:00 UTC.",
};
const ORIGIN_BODY = {
  error: "origin_not_allowed",
  message: "This origin is not allowed.",
};

describe("verify S5: concurrent sessions and daily call limit at POST /sessions", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];
  const tempDirs: string[] = [];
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

  async function makeApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
    const app = await buildApp({ logger: false, voiceMode: "echo", ...options });
    apps.push(app);
    return app;
  }

  async function closeApp(app: FastifyInstance): Promise<void> {
    const index = apps.indexOf(app);
    if (index >= 0) {
      apps.splice(index, 1);
    }
    await app.close();
  }

  function tempDbPath(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-limits-verify-"));
    tempDirs.push(dir);
    return path.join(dir, "limits.db");
  }

  function post(
    app: FastifyInstance,
    options: { readonly origin?: string; readonly payload?: unknown } = {},
  ): Promise<LightMyRequestResponse> {
    return app.inject({
      method: "POST",
      url: "/sessions",
      headers: options.origin !== undefined ? { origin: options.origin } : {},
      ...(options.payload !== undefined
        ? { payload: options.payload as Record<string, unknown> }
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

  it("verify S5: request 3 of 2 concurrent sessions gets 503 too_many_sessions with no retry-after", async () => {
    const app = await makeApp({ abuse: { maxConcurrentSessions: 2 } });

    expectCreated(await post(app));
    expectCreated(await post(app));
    const third = await post(app);
    expectRefusal(third, 503, TOO_MANY_BODY);
    expect(third.headers["retry-after"]).toBeUndefined();
  });

  it("verify S5: a slot is free after an agent call with fake adapters ends, and then the store is full again", async () => {
    const app = await makeApp({
      voiceMode: "agent",
      abuse: { maxConcurrentSessions: 1 },
      agentOptions: {
        createAdapters: ({ scheduler: callScheduler }) => ({
          vadAdapter: new FakeVadAdapter({ labels: [] }),
          sttAdapter: new FakeSttAdapter({
            scheduler: callScheduler,
            defaultText: "Hello.",
          }),
          llmAdapters: [new FakeLlmAdapter({ scheduler: callScheduler })],
          ttsAdapter: new FakeTtsAdapter({ scheduler: callScheduler }),
          toolExecutor: new FakeToolExecutor({ scheduler: callScheduler }),
        }),
      },
    });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const wsUrl = baseUrl.replace(/^http/i, "ws");

    const sessionId = expectCreated(await post(app));
    expectRefusal(await post(app), 503, TOO_MANY_BODY);

    const ws = new WebSocket(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
    );
    sockets.push(ws);
    const types: string[] = [];
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        types.push((JSON.parse(rawDataToUtf8(data)) as { type: string }).type);
      }
    });
    const closed = new Promise<number>((resolve) => {
      ws.once("close", (code) => resolve(code));
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(
      JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }),
    );
    await vi.waitFor(
      () => {
        expect(types).toContain("session_ready");
      },
      { timeout: 5_000, interval: 10 },
    );
    ws.send(JSON.stringify({ type: "end_call" }));
    expect(await closed).toBe(1000);

    await vi.waitFor(
      async () => {
        expect((await post(app)).statusCode).toBe(201);
      },
      { timeout: 3_000, interval: 20 },
    );
    expectRefusal(await post(app), 503, TOO_MANY_BODY);
  });

  it("verify S5: the daily limit refuses call 3 of 2 with retry-after to 00:00 UTC, and a new UTC day starts at 00:00", async () => {
    const clock = new VirtualClock(0, Date.UTC(2026, 0, 15, 23, 59, 0));
    const app = await makeApp({ clock, abuse: { dailyCallLimit: 2 } });

    expectCreated(await post(app));
    expectCreated(await post(app));
    const third = await post(app);
    expectRefusal(third, 503, DAILY_BODY);
    expect(third.headers["retry-after"]).toBe("60");

    clock.advance(30_000);
    const later = await post(app);
    expectRefusal(later, 503, DAILY_BODY);
    expect(later.headers["retry-after"]).toBe("30");

    clock.advance(30_000);
    expectCreated(await post(app));
    expectCreated(await post(app));
    const nextDay = await post(app);
    expectRefusal(nextDay, 503, DAILY_BODY);
    expect(nextDay.headers["retry-after"]).toBe("86400");
  });

  it("verify S5: the daily count is correct after a restart on the same database file", async () => {
    const databasePath = tempDbPath();
    const clock = new VirtualClock(0, Date.UTC(2026, 0, 15, 23, 59, 0));

    const appA = await makeApp({ databasePath, clock, abuse: { dailyCallLimit: 2 } });
    expectCreated(await post(appA));
    expectCreated(await post(appA));
    await closeApp(appA);

    const appB = await makeApp({ databasePath, clock, abuse: { dailyCallLimit: 2 } });
    expectRefusal(await post(appB), 503, DAILY_BODY);
  });

  it("verify S5: a 400 bad_request adds nothing to the daily count", async () => {
    const app = await makeApp({
      clock: new VirtualClock(0, Date.UTC(2026, 0, 15, 12, 0, 0)),
      abuse: { dailyCallLimit: 1 },
    });
    expect((await post(app, { payload: { mode: "bad" } })).statusCode).toBe(400);
    expectCreated(await post(app));
  });

  it("verify S5: a 403 origin_not_allowed makes no session and adds nothing to the daily count", async () => {
    const app = await makeApp({
      clock: new VirtualClock(0, Date.UTC(2026, 0, 15, 12, 0, 0)),
      abuse: { allowedOrigins: [DEMO], maxConcurrentSessions: 1, dailyCallLimit: 1 },
    });
    expectRefusal(await post(app, { origin: EVIL }), 403, ORIGIN_BODY);
    expectCreated(await post(app, { origin: DEMO }));
  });

  it("verify S5: a 503 too_many_sessions adds nothing to the daily count in the database file", async () => {
    const databasePath = tempDbPath();
    const app = await makeApp({
      databasePath,
      clock: new VirtualClock(0, Date.UTC(2026, 0, 15, 12, 0, 0)),
      abuse: { maxConcurrentSessions: 1, dailyCallLimit: 5 },
    });
    expectCreated(await post(app));
    expectRefusal(await post(app), 503, TOO_MANY_BODY);
    await closeApp(app);

    const handle = openDatabase(databasePath);
    try {
      expect(new DailyCallRepository(handle.db).getCount("2026-01-15")).toBe(1);
    } finally {
      handle.close();
    }
  });

  it("verify S5: when both limits are at their value, the answer is too_many_sessions", async () => {
    const app = await makeApp({
      clock: new VirtualClock(0, Date.UTC(2026, 0, 15, 12, 0, 0)),
      abuse: { maxConcurrentSessions: 1, dailyCallLimit: 1 },
    });
    expectCreated(await post(app));
    expectRefusal(await post(app), 503, TOO_MANY_BODY);
  });

  it("verify S5: with no abuse option and no abuse variable, 20 POST /sessions get 201", async () => {
    const app = await buildApp({ logger: false });
    apps.push(app);
    for (let i = 0; i < 20; i += 1) {
      expectCreated(await post(app));
    }
  });
});
