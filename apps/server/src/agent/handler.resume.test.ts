import {
  GetSessionResponseSchema,
  ServerJsonEventSchema,
  decodeAgentAudioFrame,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { buildApp } from "../app.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "../ws/raw-data.js";
import type { AgentSessionHandle } from "./handler.js";

const REPLY = "Your order 1042 has shipped. It arrives tomorrow.";
const WAIT = { timeout: 5000 };

type LogEntry = Record<string, unknown>;

function attachRecorder(ws: WebSocket) {
  const jsonEvents: ServerJsonEvent[] = [];
  const binaryFrames: Uint8Array[] = [];
  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      binaryFrames.push(rawDataToUint8Array(data));
      return;
    }
    jsonEvents.push(ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data))));
  });
  const closePromise = new Promise<{ code: number }>((resolve) => {
    ws.once("close", (code) => resolve({ code }));
  });
  const opened = new Promise<void>((resolve) => {
    ws.once("open", () => resolve());
  });
  return { jsonEvents, binaryFrames, closePromise, opened };
}

describe("agent handler: resume after a false interrupt", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    }
    for (const app of apps.splice(0)) {
      await app.close();
    }
  });

  async function startAgentCall(): Promise<{
    readonly app: FastifyInstance;
    readonly sessionId: string;
    readonly ws: WebSocket;
    readonly rec: ReturnType<typeof attachRecorder>;
    readonly logEntries: LogEntry[];
    readonly getHandle: () => AgentSessionHandle;
    readonly getLlm: () => FakeLlmAdapter;
  }> {
    const logEntries: LogEntry[] = [];
    let handle: AgentSessionHandle | null = null;
    let llm: FakeLlmAdapter | null = null;
    const app = await buildApp({
      logger: {
        level: "info",
        stream: {
          write: (chunk: string) => {
            logEntries.push(JSON.parse(chunk) as LogEntry);
          },
        },
      },
      voiceMode: "agent",
      databasePath: ":memory:",
      agentOptions: {
        createAdapters: ({ scheduler }) => {
          llm = new FakeLlmAdapter({
            scheduler,
            responses: [{ kind: "reply", text: REPLY, latencyMs: 10 }],
          });
          return {
            vadAdapter: new FakeVadAdapter({
              labels: [
                { index: 1, startMs: 100, endMs: 300, text: "hi" },
                { index: 2, startMs: 1100, endMs: 1300, text: "uh" },
              ],
            }),
            sttAdapter: new FakeSttAdapter({
              scheduler,
              turns: [
                { text: "Where is my order", latencyMs: 10 },
                { text: "uh huh", latencyMs: 10 },
              ],
            }),
            llmAdapters: [llm],
            ttsAdapter: new FakeTtsAdapter({
              scheduler,
              turns: [{ durationMs: 200, firstAudioLatencyMs: 10 }],
            }),
            toolExecutor: new FakeToolExecutor({ scheduler }),
          };
        },
        onSessionCreated: (h) => {
          handle = h;
        },
      },
    });
    apps.push(app);
    const createRes = await app.inject({
      method: "POST",
      url: "/sessions",
      payload: { mode: "agent" },
    });
    expect(createRes.statusCode).toBe(201);
    const { session_id: sessionId } = createRes.json<{ session_id: string }>();
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const ws = new WebSocket(
      `${baseUrl.replace(/^http/i, "ws")}/ws/voice?session_id=${sessionId}`,
    );
    sockets.push(ws);
    const rec = attachRecorder(ws);
    await rec.opened;
    ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await vi.waitFor(
      () =>
        expect(
          rec.jsonEvents.some((e) => e.type === "state" && e.state === "LISTENING"),
        ).toBe(true),
      WAIT,
    );
    return {
      app,
      sessionId,
      ws,
      rec,
      logEntries,
      getHandle: () => {
        if (handle === null) throw new Error("no session handle");
        return handle;
      },
      getLlm: () => {
        if (llm === null) throw new Error("no LLM adapter");
        return llm;
      },
    };
  }

  it("speech in the playback and then resume: the turn ends ok and the stored text is complete", async () => {
    const { app, sessionId, ws, rec, logEntries, getHandle, getLlm } = await startAgentCall();
    const frame = new Uint8Array(640);

    for (let i = 0; i <= 45; i += 1) ws.send(frame, { binary: true });
    await vi.waitFor(
      () =>
        expect(
          rec.jsonEvents.some((e) => e.type === "audio_start" && e.kind === "reply"),
        ).toBe(true),
      WAIT,
    );
    const handle = getHandle();

    for (let i = 46; i <= 99; i += 1) ws.send(frame, { binary: true });
    await vi.waitFor(() => expect(handle.runtime.state.heldFinalText).toBe("uh huh"), WAIT);
    const before = handle.runtime.state;
    expect(before.state).toBe("SPEAKING");
    expect(before.activeTurnId).toBe(1);
    expect(before.activeTurnKind).toBe("reply");
    expect(before.captureOrigin).toBe("playback");

    ws.send(JSON.stringify({ type: "resume", turn_id: 1, played_ms: 120, paused_ms: 250 }));
    await vi.waitFor(
      () => expect(logEntries.some((e) => e.event === "false_interrupt")).toBe(true),
      WAIT,
    );
    const falseInterrupts = logEntries.filter((e) => e.event === "false_interrupt");
    expect(falseInterrupts).toHaveLength(1);
    expect(falseInterrupts[0]).toMatchObject({
      turnId: 1,
      playedMs: 120,
      pausedMs: 250,
      pausedMsCapped: false,
    });
    const after = handle.runtime.state;
    expect(after.state).toBe("SPEAKING");
    expect(after.activeTurnId).toBe(before.activeTurnId);
    expect(after.reqGen).toBe(before.reqGen);
    expect(after.captureTurnId).toBeNull();
    expect(after.heldFinalText).toBe("");

    await vi.waitFor(
      () => expect(rec.jsonEvents.some((e) => e.type === "agent_audio_end")).toBe(true),
      WAIT,
    );
    const rxBytes = rec.binaryFrames.reduce(
      (sum, f) => sum + decodeAgentAudioFrame(f).pcm24k.byteLength,
      0,
    );
    ws.send(JSON.stringify({ type: "playback_done", turn_id: 1, played_ms: rxBytes / 48 }));
    await vi.waitFor(
      () => expect(rec.jsonEvents.some((e) => e.type === "turn_metrics")).toBe(true),
      WAIT,
    );
    await vi.waitFor(() => expect(handle.runtime.state.state).toBe("LISTENING"), WAIT);

    const metrics = rec.jsonEvents.filter((e) => e.type === "turn_metrics");
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({ turn_id: 1, outcome: "ok", interrupted: false });
    expect(rec.jsonEvents.filter((e) => e.type === "transcript_final")).toHaveLength(1);
    expect(rec.jsonEvents.some((e) => e.type === "error")).toBe(false);
    expect(getLlm().recordedCalls.length).toBe(1);

    ws.send(JSON.stringify({ type: "end_call" }));
    expect((await rec.closePromise).code).toBe(1000);

    const sessionRes = await app.inject({ method: "GET", url: `/sessions/${sessionId}` });
    expect(sessionRes.statusCode).toBe(200);
    const body = GetSessionResponseSchema.parse(sessionRes.json());
    const userItems = body.transcript.filter((t) => t.role === "user");
    expect(userItems).toHaveLength(1);
    expect(userItems[0]?.text).toBe("Where is my order");
    const agentItem = body.transcript.find((t) => t.role === "agent" && t.turn_id === 1);
    expect(agentItem?.text).toBe(REPLY);
    expect(agentItem?.interrupted).toBe(false);
    expect(body.errors).toEqual([]);
  }, 20000);

  it("resume with no active turn changes nothing and keeps the call open", async () => {
    const { ws, rec, logEntries, getHandle } = await startAgentCall();
    const handle = getHandle();
    const before = handle.runtime.state;
    expect(before.state).toBe("LISTENING");
    expect(before.activeTurnId).toBeNull();

    ws.send(JSON.stringify({ type: "resume", turn_id: 1, played_ms: 0, paused_ms: 0 }));
    ws.send(JSON.stringify({ type: "end_call" }));
    expect((await rec.closePromise).code).toBe(1000);

    expect(rec.jsonEvents.some((e) => e.type === "error")).toBe(false);
    expect(logEntries.some((e) => e.event === "false_interrupt")).toBe(false);
    const ended = rec.jsonEvents.filter((e) => e.type === "call_ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ type: "call_ended", reason: "user_end_call" });
  }, 20000);

  it("a resume with a negative paused_ms closes the WebSocket with 1002", async () => {
    const { ws, rec } = await startAgentCall();

    ws.send(JSON.stringify({ type: "resume", turn_id: 1, played_ms: 0, paused_ms: -1 }));
    expect((await rec.closePromise).code).toBe(1002);
    expect(rec.jsonEvents.filter((e) => e.type === "error")).toEqual([
      expect.objectContaining({ type: "error", code: "bad_message" }),
    ]);
  }, 20000);

  it("echo mode ignores resume", async () => {
    const app = await buildApp({ logger: false, voiceMode: "echo", databasePath: ":memory:" });
    apps.push(app);
    const createRes = await app.inject({
      method: "POST",
      url: "/sessions",
      payload: { mode: "echo" },
    });
    expect(createRes.statusCode).toBe(201);
    const { session_id: sessionId } = createRes.json<{ session_id: string }>();
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const ws = new WebSocket(
      `${baseUrl.replace(/^http/i, "ws")}/ws/voice?session_id=${sessionId}`,
    );
    sockets.push(ws);
    const rec = attachRecorder(ws);
    await rec.opened;
    ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await vi.waitFor(
      () => expect(rec.jsonEvents.some((e) => e.type === "session_ready")).toBe(true),
      WAIT,
    );

    ws.send(JSON.stringify({ type: "resume", turn_id: 1, played_ms: 10, paused_ms: 20 }));
    ws.send(JSON.stringify({ type: "end_call" }));
    expect((await rec.closePromise).code).toBe(1000);

    expect(rec.jsonEvents.some((e) => e.type === "error")).toBe(false);
    const ended = rec.jsonEvents.filter((e) => e.type === "call_ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ type: "call_ended", reason: "user_end_call" });
  }, 20000);
});
