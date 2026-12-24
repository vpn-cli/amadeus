import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ServerJsonEventSchema,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { AgentHandlerOptions } from "../agent/handler.js";
import { buildApp, getCallSummarizer, type BuildAppOptions } from "../app.js";
import { openDatabase } from "../db/client.js";
import { TurnRepository } from "../db/repo.js";
import { CallSummaryRepository } from "../db/summary-repo.js";
import type { DrainResult } from "../lifecycle/drain.js";
import type { ShutdownDrainer } from "../lifecycle/shutdown.js";
import { SystemClock, VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { rawDataToUtf8 } from "../ws/raw-data.js";
import { SUMMARY_SYSTEM_PROMPT } from "./prompt.js";
import { withSummaryDrain } from "./shutdown-drain.js";

/** The environment variables that a test of this file changes. afterEach restores them. */
const ENV_NAMES = [
  "CALL_SUMMARY",
  "CALL_SUMMARY_MODEL",
  "CALL_SUMMARY_TIMEOUT_MS",
  "VOICE_ADAPTERS",
  "LLM_PROVIDER",
] as const;

const P1 =
  '{"intent":"Check an order","orders":[{"order_id":"1042","status":"shipped"}],"result":"The agent gave the status.","follow_up":null}';

const SLOW_MS = 60_000;

type CreateAdapters = NonNullable<AgentHandlerOptions["createAdapters"]>;

/** Fake adapters for one user turn with the text "Hello agent" (as in agent/handler.test.ts). */
const createAdapters: CreateAdapters = ({ scheduler }) => ({
  vadAdapter: new FakeVadAdapter({
    labels: [{ index: 1, startMs: 100, endMs: 300, text: "hi" }],
  }),
  sttAdapter: new FakeSttAdapter({
    scheduler,
    turns: [{ text: "Hello agent", latencyMs: 10 }],
  }),
  llmAdapters: [
    new FakeLlmAdapter({
      scheduler,
      responses: [{ kind: "reply", text: "Hi human.", latencyMs: 10 }],
    }),
  ],
  ttsAdapter: new FakeTtsAdapter({
    scheduler,
    turns: [{ durationMs: 60, firstAudioLatencyMs: 10 }],
  }),
  toolExecutor: new FakeToolExecutor({ scheduler }),
});

/** The slow fake summary LLM: the request stays open until the test advances the gate. */
function makeSlowSummaryLlm(): { gate: VirtualTimerScheduler; summaryLlm: FakeLlmAdapter } {
  const gate = new VirtualTimerScheduler(new VirtualClock());
  const summaryLlm = new FakeLlmAdapter({
    scheduler: gate,
    model: "fake-summary",
    responses: [{ kind: "reply", text: P1, latencyMs: SLOW_MS }],
  });
  return { gate, summaryLlm };
}

async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  maxMs: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${maxMs} ms: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface WsRecorder {
  readonly events: ServerJsonEvent[];
  readonly closed: Promise<{ code: number; reason: string }>;
  waitFor(predicate: (event: ServerJsonEvent) => boolean, what: string): Promise<ServerJsonEvent>;
}

function attachRecorder(
  ws: WebSocket,
  onEvent?: (event: ServerJsonEvent) => void,
): WsRecorder {
  const events: ServerJsonEvent[] = [];
  const waiters: Array<{ predicate: (e: ServerJsonEvent) => boolean; resolve: (e: ServerJsonEvent) => void }> = [];
  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      return;
    }
    const event = ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data)));
    events.push(event);
    onEvent?.(event);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!.predicate(event)) {
        waiters[i]!.resolve(event);
        waiters.splice(i, 1);
      }
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
  });
  return {
    events,
    closed,
    waitFor(predicate, what) {
      const found = events.find(predicate);
      if (found !== undefined) {
        return Promise.resolve(found);
      }
      return new Promise<ServerJsonEvent>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No event: ${what}`)), 10_000);
        waiters.push({
          predicate,
          resolve: (e) => {
            clearTimeout(timer);
            resolve(e);
          },
        });
      });
    },
  };
}

describe("call summary: server wiring, route and shutdown", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];
  const tempDirs: string[] = [];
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

  function tempDbPath(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-summary-"));
    tempDirs.push(dir);
    return path.join(dir, "calls.db");
  }

  async function makeApp(options: BuildAppOptions): Promise<{ app: FastifyInstance; wsUrl: string }> {
    const app = await buildApp({ logger: false, voiceMode: "agent", ...options });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    return { app, wsUrl: baseUrl.replace(/^http/i, "ws") };
  }

  async function createSession(app: FastifyInstance): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/sessions", payload: { mode: "agent" } });
    expect(res.statusCode).toBe(201);
    return (res.json() as { session_id: string }).session_id;
  }

  async function openCall(
    wsUrl: string,
    sessionId: string,
    onEvent?: (event: ServerJsonEvent) => void,
  ): Promise<{ ws: WebSocket; rec: WsRecorder }> {
    const ws = new WebSocket(`${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`);
    sockets.push(ws);
    const rec = attachRecorder(ws, onEvent);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await rec.waitFor((e) => e.type === "session_ready", "session_ready");
    return { ws, rec };
  }

  /** Sends 46 silent frames (920 ms): the fake VAD makes one user turn. Waits for its end. */
  async function doUserTurn(ws: WebSocket, rec: WsRecorder): Promise<void> {
    const frame = new Uint8Array(640);
    for (let i = 0; i <= 45; i += 1) {
      ws.send(frame, { binary: true });
    }
    const audioEnd = await rec.waitFor((e) => e.type === "agent_audio_end", "agent_audio_end");
    if (audioEnd.type === "agent_audio_end") {
      ws.send(
        JSON.stringify({
          type: "playback_done",
          turn_id: audioEnd.turn_id,
          played_ms: audioEnd.total_bytes / 48,
        }),
      );
    }
    await rec.waitFor((e) => e.type === "turn_metrics", "turn_metrics");
  }

  async function getSummary(app: FastifyInstance, sessionId: string) {
    const res = await app.inject({ method: "GET", url: `/sessions/${sessionId}/summary` });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  }

  it("starts the request after call_ended on socket close, does not delay the close or the next call, and stores the result", async () => {
    const { gate, summaryLlm } = makeSlowSummaryLlm();
    const onCallEnded = vi.fn();
    const { app, wsUrl } = await makeApp({
      databasePath: ":memory:",
      summary: { enabled: true, model: "fake-summary", timeoutMs: SLOW_MS },
      summaryLlm,
      agentOptions: { createAdapters, onCallEnded },
    });
    const summarizer = getCallSummarizer(app);
    expect(summarizer).not.toBeNull();

    // Call 1: one user turn, then end_call.
    const id1 = await createSession(app);
    let requestsAtCallEnded: number | null = null;
    const call1 = await openCall(wsUrl, id1, (event) => {
      if (event.type === "call_ended") {
        requestsAtCallEnded = summaryLlm.recordedCalls.length;
      }
    });
    await doUserTurn(call1.ws, call1.rec);
    call1.ws.send(JSON.stringify({ type: "end_call" }));
    await call1.rec.waitFor((e) => e.type === "call_ended", "call_ended of call 1");

    // (start) No request before the client got call_ended.
    expect(requestsAtCallEnded).toBe(0);

    // (close) The socket closes with 1000 before the gate moves.
    const closed1 = await call1.rec.closed;
    expect(closed1.code).toBe(1000);

    // (open request) The request starts after the close, and stays open.
    await waitUntil(() => summaryLlm.recordedCalls.length === 1, 2_000, "summary request of call 1");
    expect(getCallSummarizer(app)!.openCount).toBe(1);
    const open = await getSummary(app, id1);
    expect(open.status).toBe(404);
    expect(open.body.error).toBe("summary_not_found");
    const session1 = await app.inject({ method: "GET", url: `/sessions/${id1}` });
    expect(session1.statusCode).toBe(200);
    expect((session1.json() as { session: { ended_at: number | null } }).session.ended_at).not.toBeNull();

    // (next call) Call 2 starts and ends while the request of call 1 is open. No user turn.
    const id2 = await createSession(app);
    const call2 = await openCall(wsUrl, id2);
    const startIndex = call2.rec.events.findIndex((e) => e.type === "session_ready");
    expect(startIndex).toBeGreaterThanOrEqual(0);
    call2.ws.send(JSON.stringify({ type: "end_call" }));
    await call2.rec.waitFor((e) => e.type === "call_ended", "call_ended of call 2");
    const closed2 = await call2.rec.closed;
    expect(closed2.code).toBe(1000);
    expect(call2.rec.events.some((e) => e.type === "turn_metrics")).toBe(false);
    expect(getCallSummarizer(app)!.openCount).toBe(1);
    await waitUntil(() => onCallEnded.mock.calls.length === 2, 2_000, "onCallEnded of call 2");

    // (result) The gate opens: the request of call 1 gives its reply.
    expect(gate.liveCount).toBe(1);
    gate.advanceBy(SLOW_MS);
    await getCallSummarizer(app)!.whenIdle();
    const done = await getSummary(app, id1);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      session_id: id1,
      status: "ok",
      intent: "Check an order",
      orders: [{ order_id: "1042", status: "shipped" }],
      result: "The agent gave the status.",
      follow_up: null,
      model: "fake-summary",
      prompt_version: "summary-v1",
      reason: null,
    });
    expect(Object.keys(done.body).sort()).toEqual(
      [
        "created_at",
        "follow_up",
        "intent",
        "model",
        "orders",
        "prompt_version",
        "reason",
        "result",
        "session_id",
        "status",
      ].sort(),
    );
    expect(typeof done.body.created_at).toBe("number");

    // (skipped) Call 2 has no user turn: no request.
    const skipped = await getSummary(app, id2);
    expect(skipped.status).toBe(200);
    expect(skipped.body).toMatchObject({
      session_id: id2,
      status: "skipped",
      reason: "no_user_turn",
      intent: null,
      orders: null,
      result: null,
      follow_up: null,
    });

    // (counts) One request in total; onCallEnded of agentOptions once for each session.
    expect(summaryLlm.recordedCalls.length).toBe(1);
    expect(onCallEnded).toHaveBeenCalledTimes(2);
    expect(onCallEnded.mock.calls.map((call) => call[0])).toEqual([
      { sessionId: id1 },
      { sessionId: id2 },
    ]);

    // (request) No tools, the summary system prompt, and the transcript of call 1.
    const request = summaryLlm.recordedCalls[0]!;
    expect(request.tools).toHaveLength(0);
    expect(request.messages[0]!.content).toBe(SUMMARY_SYSTEM_PROMPT);
    expect(request.messages[1]!.content).toContain("Hello agent");
  });

  it("is off by default: no summarizer and no summary row", async () => {
    const onCallEnded = vi.fn();
    const { app, wsUrl } = await makeApp({
      databasePath: ":memory:",
      agentOptions: { createAdapters, onCallEnded },
    });
    expect(getCallSummarizer(app)).toBeNull();

    const id = await createSession(app);
    const call = await openCall(wsUrl, id);
    await doUserTurn(call.ws, call.rec);
    call.ws.send(JSON.stringify({ type: "end_call" }));
    expect((await call.rec.closed).code).toBe(1000);
    await waitUntil(() => onCallEnded.mock.calls.length === 1, 2_000, "onCallEnded");

    const res = await getSummary(app, id);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("summary_not_found");
  });

  it("summarizes a call whose socket dropped with no end_call (fake summary adapter)", async () => {
    process.env.VOICE_ADAPTERS = "fake";
    const { app, wsUrl } = await makeApp({
      databasePath: ":memory:",
      summary: { enabled: true },
      agentOptions: { createAdapters },
    });
    expect(getCallSummarizer(app)).not.toBeNull();

    const id = await createSession(app);
    const call = await openCall(wsUrl, id);
    await doUserTurn(call.ws, call.rec);
    call.ws.terminate();
    await call.rec.closed;

    await waitUntil(
      async () => (await getSummary(app, id)).status === 200,
      5_000,
      "summary of the dropped call",
    );
    const res = await getSummary(app, id);
    expect(res.body).toMatchObject({
      status: "ok",
      intent: "Fake summary: the caller spoke with the agent.",
      model: "openai/gpt-oss-20b",
      reason: null,
    });
  });

  it("stores failed / shutdown for an open request when the app closes", async () => {
    const { summaryLlm } = makeSlowSummaryLlm();
    const databasePath = tempDbPath();
    const app = await buildApp({
      logger: false,
      voiceMode: "agent",
      databasePath,
      summary: { enabled: true, model: "fake-summary", timeoutMs: SLOW_MS },
      summaryLlm,
      agentOptions: { createAdapters },
    });
    let appClosed = false;
    try {
      const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsUrl = baseUrl.replace(/^http/i, "ws");
      const id = await createSession(app);
      const call = await openCall(wsUrl, id);
      await doUserTurn(call.ws, call.rec);
      call.ws.send(JSON.stringify({ type: "end_call" }));
      expect((await call.rec.closed).code).toBe(1000);
      await waitUntil(() => summaryLlm.recordedCalls.length === 1, 2_000, "summary request");
      expect(getCallSummarizer(app)!.openCount).toBe(1);

      await app.close();
      appClosed = true;

      const handle = openDatabase(databasePath);
      try {
        const record = new CallSummaryRepository(handle.db).get(id);
        expect(record).toMatchObject({ status: "failed", reason: "shutdown", fields: null });
        const summaryUsage = new TurnRepository(handle.db)
          .getTurnUsage(id)
          .filter((row) => row.turnId === 0);
        expect(summaryUsage).toHaveLength(1);
        expect(summaryUsage[0]).toMatchObject({
          turnId: 0,
          llmRequests: 1,
          llmRequestsWithoutUsage: 1,
        });
      } finally {
        handle.close();
      }
    } finally {
      if (!appClosed) {
        await app.close();
      }
    }
  });

  it("withSummaryDrain aborts an open request at the drain limit", async () => {
    const { summaryLlm } = makeSlowSummaryLlm();
    const { app, wsUrl } = await makeApp({
      databasePath: ":memory:",
      summary: { enabled: true, model: "fake-summary", timeoutMs: SLOW_MS },
      summaryLlm,
      agentOptions: { createAdapters },
    });
    const id = await createSession(app);
    const call = await openCall(wsUrl, id);
    await doUserTurn(call.ws, call.rec);
    call.ws.send(JSON.stringify({ type: "end_call" }));
    expect((await call.rec.closed).code).toBe(1000);
    await waitUntil(() => summaryLlm.recordedCalls.length === 1, 2_000, "summary request");

    const idle: DrainResult = {
      outcome: "idle",
      waitedMs: 0,
      closedByServer: 0,
      terminated: 0,
      unclosed: 0,
    };
    const inner: ShutdownDrainer = {
      drain: () => Promise.resolve(idle),
      forceNow: () => {},
    };
    const drainer = withSummaryDrain({
      inner,
      summarizer: getCallSummarizer(app),
      clock: new SystemClock(),
    });
    await drainer.drain(50);

    expect(getCallSummarizer(app)!.openCount).toBe(0);
    const res = await getSummary(app, id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "failed", reason: "shutdown", intent: null, orders: null });
  });

  it("GET /sessions/:id/summary gives 400 for a bad ID and 404 for an unknown session", async () => {
    const { app } = await makeApp({ databasePath: ":memory:" });
    const bad = await getSummary(app, "not-a-uuid");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("bad_request");
    const unknown = await getSummary(app, randomUUID());
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toBe("not_found");
  });

  it("rejects buildApp for a wrong CALL_SUMMARY value", async () => {
    process.env.CALL_SUMMARY = "yes";
    const error: unknown = await buildApp({
      logger: false,
      voiceMode: "agent",
      databasePath: ":memory:",
    }).then(
      async (app) => {
        apps.push(app);
        return null;
      },
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("CALL_SUMMARY");
  });
});
