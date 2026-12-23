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

const TOO_MANY_SESSIONS = {
  error: "too_many_sessions",
  message: "All call slots are in use. Try again later.",
};
const DAILY_LIMIT_REACHED = {
  error: "daily_limit_reached",
  message: "The daily call limit is reached. Try again after 00:00 UTC.",
};
const DAY = "2026-01-15";
/** 60 s before 00:00 UTC of 2026-01-16. */
const ONE_MINUTE_BEFORE_MIDNIGHT = Date.UTC(2026, 0, 15, 23, 59, 0, 0);
const NOON = Date.UTC(2026, 0, 15, 12, 0, 0, 0);

describe("concurrent sessions and daily call limit at POST /sessions", () => {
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
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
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
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-session-limits-"));
    tempDirs.push(dir);
    return path.join(dir, "limits.db");
  }

  function readDailyCount(databasePath: string, day: string): number {
    const handle = openDatabase(databasePath);
    try {
      return new DailyCallRepository(handle.db).getCount(day);
    } finally {
      handle.close();
    }
  }

  function post(
    app: FastifyInstance,
    options: { readonly origin?: string; readonly payload?: Record<string, unknown> } = {},
  ): Promise<LightMyRequestResponse> {
    return app.inject({
      method: "POST",
      url: "/sessions",
      headers: options.origin !== undefined ? { origin: options.origin } : {},
      ...(options.payload !== undefined ? { payload: options.payload } : {}),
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
    body: { readonly error: string; readonly message: string },
  ): void {
    expect(res.statusCode).toBe(503);
    expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
    expect(JSON.parse(res.body)).toStrictEqual(body);
  }

  it("max concurrent sessions: off by default", async () => {
    const app = await makeApp();
    for (let i = 0; i < 20; i += 1) {
      expectCreated(await post(app));
    }
  });

  it("max concurrent sessions: no refusal below the value and 503 too_many_sessions at the value", async () => {
    const app = await makeApp({ abuse: { maxConcurrentSessions: 2 } });

    expectCreated(await post(app));
    expectCreated(await post(app));
    const third = await post(app);
    expectRefusal(third, TOO_MANY_SESSIONS);
    expect(third.headers["retry-after"]).toBeUndefined();
    // The store stays full: a second refusal follows.
    expectRefusal(await post(app), TOO_MANY_SESSIONS);
  });

  it("max concurrent sessions: a slot is free after a call with fake adapters ends", async () => {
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
    expectRefusal(await post(app), TOO_MANY_SESSIONS);

    const ws = new WebSocket(`${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`);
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
    ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await vi.waitFor(
      () => {
        expect(types).toContain("session_ready");
      },
      { timeout: 5_000, interval: 10 },
    );
    // The open call holds the only slot.
    expectRefusal(await post(app), TOO_MANY_SESSIONS);

    ws.send(JSON.stringify({ type: "end_call" }));
    expect(await closed).toBe(1000);

    // The server frees the slot on the close event of its own socket, which can come later.
    await vi.waitFor(
      async () => {
        expect((await post(app)).statusCode).toBe(201);
      },
      { timeout: 3_000, interval: 20 },
    );
    expectRefusal(await post(app), TOO_MANY_SESSIONS);
  });

  it("daily call limit: off by default", async () => {
    const databasePath = tempDbPath();
    const app = await makeApp({
      databasePath,
      clock: new VirtualClock(0, NOON),
    });
    for (let i = 0; i < 20; i += 1) {
      expectCreated(await post(app));
    }
    await closeApp(app);
    // With no limit, the handler does not write daily_call_counts.
    expect(readDailyCount(databasePath, DAY)).toBe(0);
  });

  it("daily call limit: no refusal below the value and 503 daily_limit_reached at the value", async () => {
    const app = await makeApp({
      clock: new VirtualClock(0, NOON),
      abuse: { dailyCallLimit: 2 },
    });

    expectCreated(await post(app));
    expectCreated(await post(app));
    const third = await post(app);
    expectRefusal(third, DAILY_LIMIT_REACHED);
    // 12 h to 00:00 UTC.
    expect(third.headers["retry-after"]).toBe("43200");
  });

  it("daily call limit: the count is correct after a server restart", async () => {
    const databasePath = tempDbPath();
    const clock = new VirtualClock(0, ONE_MINUTE_BEFORE_MIDNIGHT);

    const appA = await makeApp({ databasePath, clock, abuse: { dailyCallLimit: 2 } });
    expectCreated(await post(appA));
    expectCreated(await post(appA));
    await closeApp(appA);
    expect(readDailyCount(databasePath, DAY)).toBe(2);

    const appB = await makeApp({ databasePath, clock, abuse: { dailyCallLimit: 2 } });
    const res = await post(appB);
    expectRefusal(res, DAILY_LIMIT_REACHED);
    expect(res.headers["retry-after"]).toBe("60");
  });

  it("daily call limit: a new day starts at 00:00 UTC on the fake clock", async () => {
    const clock = new VirtualClock(0, ONE_MINUTE_BEFORE_MIDNIGHT);
    const app = await makeApp({ clock, abuse: { dailyCallLimit: 2 } });

    expectCreated(await post(app));
    expectCreated(await post(app));
    const third = await post(app);
    expectRefusal(third, DAILY_LIMIT_REACHED);
    expect(third.headers["retry-after"]).toBe("60");

    clock.advance(30_000);
    const later = await post(app);
    expectRefusal(later, DAILY_LIMIT_REACHED);
    expect(later.headers["retry-after"]).toBe("30");

    // 1 ms before 00:00 UTC: the same day, retry-after rounds up to 1 s.
    clock.advance(29_999);
    const lastMs = await post(app);
    expectRefusal(lastMs, DAILY_LIMIT_REACHED);
    expect(lastMs.headers["retry-after"]).toBe("1");

    clock.advance(1);
    expectCreated(await post(app));
    expectCreated(await post(app));
    const nextDay = await post(app);
    expectRefusal(nextDay, DAILY_LIMIT_REACHED);
    expect(nextDay.headers["retry-after"]).toBe("86400");
  });

  it("a refused request makes no session and adds nothing to the daily count", async () => {
    // (a) A 400 bad_request adds nothing.
    const appA = await makeApp({
      clock: new VirtualClock(0, NOON),
      abuse: { dailyCallLimit: 1 },
    });
    expect((await post(appA, { payload: { mode: "bad" } })).statusCode).toBe(400);
    expectCreated(await post(appA));
    await closeApp(appA);

    // (b) A 403 origin_not_allowed makes no session and adds nothing.
    const appB = await makeApp({
      clock: new VirtualClock(0, NOON),
      abuse: {
        allowedOrigins: ["https://demo.example.com"],
        maxConcurrentSessions: 1,
        dailyCallLimit: 1,
      },
    });
    const forbidden = await post(appB, { origin: "https://evil.example" });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json<{ error: string }>().error).toBe("origin_not_allowed");
    expectCreated(await post(appB, { origin: "https://demo.example.com" }));
    await closeApp(appB);

    // (c) A 503 too_many_sessions adds nothing to the count in the database file.
    const databasePath = tempDbPath();
    const appC = await makeApp({
      databasePath,
      clock: new VirtualClock(0, NOON),
      abuse: { maxConcurrentSessions: 1, dailyCallLimit: 5 },
    });
    expectCreated(await post(appC));
    expectRefusal(await post(appC), TOO_MANY_SESSIONS);
    expectRefusal(await post(appC), TOO_MANY_SESSIONS);
    await closeApp(appC);
    expect(readDailyCount(databasePath, DAY)).toBe(1);

    // (d) When both limits are at their value, the answer is too_many_sessions.
    const appD = await makeApp({
      clock: new VirtualClock(0, NOON),
      abuse: { maxConcurrentSessions: 1, dailyCallLimit: 1 },
    });
    expectCreated(await post(appD));
    expectRefusal(await post(appD), TOO_MANY_SESSIONS);
  });
});
