import {
  GetSessionResponseSchema,
  ServerJsonEventSchema,
  type ServerJsonEvent,
  type SessionMode,
} from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type {
  AgentHandlerOptions,
  AgentSessionHandle,
} from "../agent/handler.js";
import { buildApp } from "../app.js";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { rawDataToUtf8 } from "../ws/raw-data.js";
import { ConnectionDrainer } from "./drain.js";

const MAX_DRAIN_MS = 10_000;

interface CallClient {
  readonly ws: WebSocket;
  readonly sessionId: string;
  readonly events: ServerJsonEvent[];
  readonly closed: Promise<{ code: number; reason: string }>;
  waitFor(predicate: (events: readonly ServerJsonEvent[]) => boolean): Promise<void>;
}

interface TestApp {
  readonly app: FastifyInstance;
  readonly baseUrl: string;
  readonly wsUrl: string;
}

describe("readiness endpoint and session gate during drain", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];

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
  });

  function makeDrainer() {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const drainer = new ConnectionDrainer({ scheduler, clock });
    return { scheduler, drainer };
  }

  async function startTestApp(options: {
    readonly drainer?: ConnectionDrainer;
    readonly voiceMode?: SessionMode;
    readonly agentOptions?: AgentHandlerOptions;
  }): Promise<TestApp> {
    const app = await buildApp({
      logger: false,
      voiceMode: options.voiceMode ?? "echo",
      ...(options.drainer !== undefined ? { drainer: options.drainer } : {}),
      ...(options.agentOptions !== undefined
        ? { agentOptions: options.agentOptions }
        : {}),
    });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    return { app, baseUrl, wsUrl: baseUrl.replace(/^http/i, "ws") };
  }

  async function createSession(baseUrl: string): Promise<string> {
    const res = await fetch(`${baseUrl}/sessions`, { method: "POST" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { session_id: string };
    return body.session_id;
  }

  async function connectCall(
    wsUrl: string,
    sessionId: string,
  ): Promise<CallClient> {
    const ws = new WebSocket(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
    );
    sockets.push(ws);
    const events: ServerJsonEvent[] = [];
    const waiters: Array<() => void> = [];
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        return;
      }
      events.push(ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data))));
      for (const notify of waiters.splice(0)) {
        notify();
      }
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once("close", (code, reason) => {
        resolve({ code, reason: reason.toString("utf8") });
      });
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const client: CallClient = {
      ws,
      sessionId,
      events,
      closed,
      async waitFor(predicate) {
        while (!predicate(events)) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
      },
    };
    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
    );
    await client.waitFor((list) => list.some((e) => e.type === "session_ready"));
    return client;
  }

  async function openCall(t: TestApp): Promise<CallClient> {
    return connectCall(t.wsUrl, await createSession(t.baseUrl));
  }

  /**
   * Sends one ws ping and waits for the pong, or for the close. A frame that
   * the server sent before the pong (a notice or a close) arrives before it.
   */
  function pingRoundTrip(ws: WebSocket): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        ws.off("pong", done);
        ws.off("close", done);
        resolve();
      };
      ws.on("pong", done);
      ws.on("close", done);
      ws.ping();
    });
  }

  async function getReadyz(baseUrl: string) {
    const res = await fetch(`${baseUrl}/readyz`);
    return { status: res.status, body: (await res.json()) as unknown };
  }

  it("GET /readyz returns 200 and ready when no drain runs", async () => {
    const { drainer } = makeDrainer();
    const t = await startTestApp({ drainer });

    expect(await getReadyz(t.baseUrl)).toEqual({
      status: 200,
      body: { ready: true, draining: false, open_calls: 0 },
    });
  });

  it("uses a default drainer when no drainer option is given", async () => {
    const t = await startTestApp({});

    expect(await getReadyz(t.baseUrl)).toEqual({
      status: 200,
      body: { ready: true, draining: false, open_calls: 0 },
    });

    const call = await openCall(t);
    expect(await getReadyz(t.baseUrl)).toEqual({
      status: 200,
      body: { ready: true, draining: false, open_calls: 1 },
    });

    call.ws.close(1000, "done");
    await call.closed;
  });

  it("during a drain: /readyz 503, /healthz 200, POST /sessions 503 server_draining with retry-after 5", async () => {
    const { drainer } = makeDrainer();
    const t = await startTestApp({ drainer });
    await openCall(t);

    void drainer.drain(MAX_DRAIN_MS);

    expect(await getReadyz(t.baseUrl)).toEqual({
      status: 503,
      body: { ready: false, draining: true, open_calls: 1 },
    });

    const health = await fetch(`${t.baseUrl}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const created = await fetch(`${t.baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "echo" }),
    });
    expect(created.status).toBe(503);
    expect(created.headers.get("retry-after")).toBe("5");
    expect(await created.json()).toEqual({
      error: "server_draining",
      message: "The server is restarting. Try again.",
    });
  });

  it("a session made before the drain still connects and gets session_ready", async () => {
    const { drainer } = makeDrainer();
    const t = await startTestApp({ drainer });
    await openCall(t);
    const earlySessionId = await createSession(t.baseUrl);

    void drainer.drain(MAX_DRAIN_MS);
    const late = await connectCall(t.wsUrl, earlySessionId);
    await late.waitFor((list) => list.some((e) => e.type === "state"));

    expect(late.events.map((e) => e.type)).toEqual(["session_ready", "state"]);
    expect(drainer.openCount).toBe(2);
    expect((await getReadyz(t.baseUrl)).body).toEqual({
      ready: false,
      draining: true,
      open_calls: 2,
    });
  });

  it("at the drain limit the client gets the server_shutdown error, then close 1001 server_shutdown", async () => {
    const { drainer, scheduler } = makeDrainer();
    const t = await startTestApp({ drainer });
    const call = await openCall(t);

    const drained = drainer.drain(MAX_DRAIN_MS);
    scheduler.advanceBy(MAX_DRAIN_MS - 1);
    await pingRoundTrip(call.ws);
    expect(call.events.some((e) => e.type === "error")).toBe(false);
    expect(call.ws.readyState).toBe(WebSocket.OPEN);

    scheduler.advanceBy(1);
    const closed = await call.closed;
    const result = await drained;

    expect(call.events.at(-1)).toEqual({
      type: "error",
      code: "server_shutdown",
      stage: "session",
      message: "The server is restarting. Start a new call.",
      recoverable: false,
    });
    expect(closed).toEqual({ code: 1001, reason: "server_shutdown" });
    expect(result).toEqual({
      outcome: "deadline",
      waitedMs: MAX_DRAIN_MS,
      closedByServer: 1,
      terminated: 0,
      unclosed: 0,
    });
    expect(drainer.openCount).toBe(0);
  });

  it("an end_call during the drain ends it with outcome idle", async () => {
    const { drainer, scheduler } = makeDrainer();
    const t = await startTestApp({ drainer });
    const call = await openCall(t);

    const drained = drainer.drain(MAX_DRAIN_MS);
    scheduler.advanceBy(1_500);
    call.ws.send(JSON.stringify({ type: "end_call" }));

    const closed = await call.closed;
    const result = await drained;

    expect(closed.code).toBe(1000);
    expect(call.events.some((e) => e.type === "error")).toBe(false);
    expect(result).toEqual({
      outcome: "idle",
      waitedMs: 1_500,
      closedByServer: 0,
      terminated: 0,
      unclosed: 0,
    });
    expect(scheduler.liveCount).toBe(0);
  });

  it("an agent call that the drain closes ends through handleWsClose with end_reason ws_drop", async () => {
    const { drainer, scheduler } = makeDrainer();
    const handles: AgentSessionHandle[] = [];
    const t = await startTestApp({
      drainer,
      voiceMode: "agent",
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
        onSessionCreated: (handle) => {
          handles.push(handle);
        },
      },
    });
    const call = await openCall(t);
    expect(handles).toHaveLength(1);
    const handle = handles[0]!;

    const drained = drainer.drain(MAX_DRAIN_MS);
    scheduler.advanceBy(MAX_DRAIN_MS);
    const closed = await call.closed;
    const result = await drained;

    expect(closed).toEqual({ code: 1001, reason: "server_shutdown" });
    expect(call.events.at(-1)).toMatchObject({
      type: "error",
      code: "server_shutdown",
    });
    expect(call.events.some((e) => e.type === "call_ended")).toBe(false);
    expect(result.outcome).toBe("deadline");

    await new Promise<void>((resolve) => {
      const check = () => {
        if (handle.runtime.isClosed) {
          resolve();
          return;
        }
        setTimeout(check, 10);
      };
      check();
    });

    const res = await fetch(`${t.baseUrl}/sessions/${call.sessionId}`);
    expect(res.status).toBe(200);
    const body = GetSessionResponseSchema.parse(await res.json());
    expect(body.session.ended_at).not.toBeNull();
    expect(body.session.end_reason).toBe("ws_drop");
  });
});
