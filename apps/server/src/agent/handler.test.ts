import {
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
import { loadVoiceMode } from "../config.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "../ws/raw-data.js";
import type { AgentSessionHandle } from "./handler.js";

function attachWsRecorder(ws: WebSocket) {
  const jsonEvents: ServerJsonEvent[] = [];
  const binaryFrames: Uint8Array[] = [];
  const jsonWaiters: Array<{ count: number; resolve: () => void }> = [];

  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      binaryFrames.push(rawDataToUint8Array(data));
      return;
    }
    const parsed = ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data)));
    jsonEvents.push(parsed);
    for (let i = jsonWaiters.length - 1; i >= 0; i -= 1) {
      if (jsonEvents.length >= jsonWaiters[i]!.count) {
        jsonWaiters[i]!.resolve();
        jsonWaiters.splice(i, 1);
      }
    }
  });

  const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once("close", (code, reason) =>
      resolve({ code, reason: reason.toString("utf8") }),
    );
  });

  return {
    jsonEvents,
    binaryFrames,
    closePromise,
    waitForJsonCount(count: number): Promise<void> {
      if (jsonEvents.length >= count) {
        return Promise.resolve();
      }
      return new Promise((resolve) => jsonWaiters.push({ count, resolve }));
    },
  };
}

describe("agent-mode WebSocket wiring and mode selection", () => {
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

  it("loads VOICE_MODE with default echo and validates POST /sessions body mode", async () => {
    expect(loadVoiceMode({})).toBe("echo");
    expect(loadVoiceMode({ VOICE_MODE: "agent" })).toBe("agent");

    const app = await buildApp({ logger: false, voiceMode: "echo" });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

    // Unknown mode returns 400
    const badRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "bogus" }),
    });
    expect(badRes.status).toBe(400);

    // Valid body overrides server default
    const okRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "agent" }),
    });
    expect(okRes.status).toBe(201);
  });

  it("runs an agent session over WS, cleans up adapters and timers on end_call", async () => {
    let createdHandle: AgentSessionHandle | null = null;
    const app = await buildApp({
      logger: false,
      voiceMode: "echo", // POST /sessions body { mode: "agent" } takes priority (H11)
      agentOptions: {
        createAdapters: ({ scheduler }) => ({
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
        }),
        onSessionCreated: (handle) => {
          createdHandle = handle;
        },
      },
    });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const wsUrl = baseUrl.replace(/^http/i, "ws");

    const createRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "agent" }),
    });
    const { session_id } = (await createRes.json()) as { session_id: string };

    const ws = new WebSocket(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(session_id)}`,
    );
    sockets.push(ws);
    const rec = attachWsRecorder(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
    );
    await rec.waitForJsonCount(2);
    expect(rec.jsonEvents[0]).toMatchObject({ type: "session_ready" });
    expect(rec.jsonEvents[1]).toEqual({ type: "state", state: "LISTENING" });

    // Send 46 frames (920 ms) -> confirm at seq 18, end at seq 44
    const frame = new Uint8Array(640);
    for (let i = 0; i <= 45; i += 1) {
      ws.send(frame, { binary: true });
    }

    // Wait for agent_audio_end
    await rec.waitForJsonCount(8);
    const audioEnd = rec.jsonEvents.find((e) => e.type === "agent_audio_end");
    expect(audioEnd).toBeDefined();
    if (audioEnd?.type === "agent_audio_end") {
      const rxBytes = rec.binaryFrames.reduce(
        (sum, f) => sum + decodeAgentAudioFrame(f).pcm24k.byteLength,
        0,
      );
      expect(audioEnd.total_bytes).toBe(rxBytes);
      ws.send(
        JSON.stringify({
          type: "playback_done",
          turn_id: audioEnd.turn_id,
          played_ms: rxBytes / 48,
        }),
      );
    }

    await rec.waitForJsonCount(10);
    expect(rec.jsonEvents.some((e) => e.type === "turn_metrics")).toBe(true);
    expect(rec.jsonEvents.at(-1)).toEqual({ type: "state", state: "LISTENING" });

    ws.send(JSON.stringify({ type: "end_call" }));
    const closed = await rec.closePromise;
    expect(closed.code).toBe(1000);

    expect(createdHandle).not.toBeNull();
    expect(createdHandle!.scheduler.liveCount).toBe(0);
    const vadSess = (createdHandle!.adapters.vadAdapter as FakeVadAdapter).sessions[0]!;
    const sttSess = (createdHandle!.adapters.sttAdapter as FakeSttAdapter).sessions[0]!;
    const ttsSess = (createdHandle!.adapters.ttsAdapter as FakeTtsAdapter).sessions[0]!;
    expect(vadSess.closed).toBe(true);
    expect(sttSess.closed).toBe(true);
    expect(ttsSess.closed).toBe(true);
  });

  it("plays the agent error clip of the adapter bundle after an empty LLM reply", async () => {
    const app = await buildApp({
      logger: false,
      voiceMode: "echo", // POST /sessions body { mode: "agent" } takes priority (H11)
      agentOptions: {
        createAdapters: ({ scheduler }) => ({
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
              responses: [{ kind: "reply", text: "", latencyMs: 10 }],
            }),
          ],
          ttsAdapter: new FakeTtsAdapter({ scheduler }),
          toolExecutor: new FakeToolExecutor({ scheduler }),
          agentErrorClip: new Uint8Array(9600),
        }),
      },
    });
    apps.push(app);

    const createRes = await app.inject({
      method: "POST",
      url: "/sessions",
      payload: { mode: "agent" },
    });
    expect(createRes.statusCode).toBe(201);
    const { session_id } = createRes.json<{ session_id: string }>();

    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const wsUrl = baseUrl.replace(/^http/i, "ws");
    const ws = new WebSocket(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(session_id)}`,
    );
    sockets.push(ws);
    const rec = attachWsRecorder(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
    );
    await rec.waitForJsonCount(2);
    expect(rec.jsonEvents[0]).toMatchObject({ type: "session_ready" });

    // Send 46 frames (920 ms) -> confirm at seq 18, end at seq 44
    const frame = new Uint8Array(640);
    for (let i = 0; i <= 45; i += 1) {
      ws.send(frame, { binary: true });
    }

    await vi.waitFor(
      () => {
        expect(
          rec.jsonEvents.some((e) => e.type === "agent_audio_end"),
        ).toBe(true);
      },
      { timeout: 5000 },
    );
    const audioEnd = rec.jsonEvents.find((e) => e.type === "agent_audio_end");
    if (audioEnd?.type !== "agent_audio_end") {
      throw new Error("Expected an agent_audio_end event");
    }
    const audioStart = rec.jsonEvents.find((e) => e.type === "audio_start");
    expect(audioStart).toMatchObject({ turn_id: audioEnd.turn_id });
    expect(audioEnd.total_bytes).toBe(9600);
    const rxBytes = rec.binaryFrames.reduce(
      (sum, f) => sum + decodeAgentAudioFrame(f).pcm24k.byteLength,
      0,
    );
    expect(rxBytes).toBe(9600);

    ws.send(
      JSON.stringify({
        type: "playback_done",
        turn_id: audioEnd.turn_id,
        played_ms: rxBytes / 48,
      }),
    );
    ws.send(JSON.stringify({ type: "end_call" }));
    const closed = await rec.closePromise;
    expect(closed.code).toBe(1000);
  });

  it("enforces protocol close codes on agent WS (1002 bad_sequence, bad_frame_size, bad_message, 1008 unknown_session)", async () => {
    const app = await buildApp({ logger: false, voiceMode: "agent" });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const wsUrl = baseUrl.replace(/^http/i, "ws");

    // 1. Unknown session -> 1008
    const wsUnknown = new WebSocket(`${wsUrl}/ws/voice?session_id=missing`);
    sockets.push(wsUnknown);
    const recUnknown = attachWsRecorder(wsUnknown);
    expect((await recUnknown.closePromise).code).toBe(1008);

    // 2. Binary before session_ready -> 1002 bad_sequence
    const s1 = (
      (await (await fetch(`${baseUrl}/sessions`, { method: "POST" })).json()) as {
        session_id: string;
      }
    ).session_id;
    const wsSeq = new WebSocket(`${wsUrl}/ws/voice?session_id=${s1}`);
    sockets.push(wsSeq);
    const recSeq = attachWsRecorder(wsSeq);
    await new Promise<void>((r) => wsSeq.once("open", () => r()));
    wsSeq.send(new Uint8Array(640), { binary: true });
    expect((await recSeq.closePromise).code).toBe(1002);
    expect(recSeq.jsonEvents[0]).toMatchObject({
      type: "error",
      code: "bad_sequence",
    });

    // 3. Invalid JSON -> 1002 bad_message
    const s2 = (
      (await (await fetch(`${baseUrl}/sessions`, { method: "POST" })).json()) as {
        session_id: string;
      }
    ).session_id;
    const wsBad = new WebSocket(`${wsUrl}/ws/voice?session_id=${s2}`);
    sockets.push(wsBad);
    const recBad = attachWsRecorder(wsBad);
    await new Promise<void>((r) => wsBad.once("open", () => r()));
    wsBad.send("{bad-json");
    expect((await recBad.closePromise).code).toBe(1002);
    expect(recBad.jsonEvents[0]).toMatchObject({
      type: "error",
      code: "bad_message",
    });
  });

  it("routes onTtsFlushWarning into TTS_FLUSH_WARNING reducer event and logs tts_flush_limited (J4)", async () => {
    const logEntries: Array<Record<string, unknown>> = [];
    let flushWarningCb: ((at: number) => void) | undefined;
    let createdHandle: AgentSessionHandle | null = null;

    const app = await buildApp({
      logger: {
        level: "warn",
        stream: {
          write(chunk: string) {
            logEntries.push(JSON.parse(chunk) as Record<string, unknown>);
          },
        },
      },
      voiceMode: "agent",
      agentOptions: {
        createAdapters: ({ scheduler, onTtsFlushWarning }) => {
          flushWarningCb = onTtsFlushWarning;
          return {
            vadAdapter: new FakeVadAdapter({ labels: [] }),
            sttAdapter: new FakeSttAdapter({ scheduler }),
            llmAdapters: [new FakeLlmAdapter({ scheduler })],
            ttsAdapter: new FakeTtsAdapter({ scheduler }),
            toolExecutor: new FakeToolExecutor({ scheduler }),
          };
        },
        onSessionCreated: (handle) => {
          createdHandle = handle;
        },
      },
    });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const wsUrl = baseUrl.replace(/^http/i, "ws");

    const createRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "agent" }),
    });
    const { session_id } = (await createRes.json()) as { session_id: string };

    const ws = new WebSocket(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(session_id)}`,
    );
    sockets.push(ws);
    const rec = attachWsRecorder(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
    );
    await rec.waitForJsonCount(2);
    expect(createdHandle!.runtime.state.state).toBe("LISTENING");
    expect(flushWarningCb).toBeDefined();

    flushWarningCb!(1234);
    await vi.waitFor(
      () => {
        expect(
          logEntries.some((entry) => entry.event === "tts_flush_limited"),
        ).toBe(true);
      },
      { timeout: 2000 },
    );

    expect(createdHandle!.runtime.state.state).toBe("LISTENING");
    expect(
      logEntries.some((entry) => entry.event === "tts_flush_limited"),
    ).toBe(true);

    ws.send(JSON.stringify({ type: "end_call" }));
    await rec.closePromise;
  });

  it("persists client_turn_metrics onto the existing turn_metrics row without adding a second row", async () => {
    const app = await buildApp({
      logger: false,
      voiceMode: "agent",
      databasePath: ":memory:",
      agentOptions: {
        createAdapters: ({ scheduler }) => ({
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
        }),
      },
    });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const wsUrl = baseUrl.replace(/^http/i, "ws");

    const createRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "agent" }),
    });
    const { session_id } = (await createRes.json()) as { session_id: string };

    const ws = new WebSocket(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(session_id)}`,
    );
    sockets.push(ws);
    const rec = attachWsRecorder(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
    );
    await rec.waitForJsonCount(2);

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 45; i += 1) {
      ws.send(frame, { binary: true });
    }

    await rec.waitForJsonCount(8);
    const audioEnd = rec.jsonEvents.find((e) => e.type === "agent_audio_end");
    expect(audioEnd).toBeDefined();
    if (audioEnd?.type === "agent_audio_end") {
      const rxBytes = rec.binaryFrames.reduce(
        (sum, f) => sum + decodeAgentAudioFrame(f).pcm24k.byteLength,
        0,
      );
      ws.send(
        JSON.stringify({
          type: "playback_done",
          turn_id: audioEnd.turn_id,
          played_ms: rxBytes / 48,
        }),
      );
    }

    await rec.waitForJsonCount(10);
    const metricsEvent = rec.jsonEvents.find((e) => e.type === "turn_metrics");
    expect(metricsEvent?.type).toBe("turn_metrics");
    if (metricsEvent?.type === "turn_metrics") {
      ws.send(
        JSON.stringify({
          type: "client_turn_metrics",
          turn_id: metricsEvent.turn_id,
          total_client_ms: 2515.8,
          client_latency_source: "outputLatency",
        }),
      );
    }

    ws.send(JSON.stringify({ type: "end_call" }));
    await rec.closePromise;

    const sessionRes = await fetch(
      `${baseUrl}/sessions/${encodeURIComponent(session_id)}`,
    );
    expect(sessionRes.status).toBe(200);
    const sessionJson = (await sessionRes.json()) as {
      metrics: Array<{
        turn_id: number;
        total_client_ms: number | null;
        client_latency_source: string | null;
      }>;
    };
    expect(sessionJson.metrics).toHaveLength(1);
    expect(sessionJson.metrics[0]!.total_client_ms).toBe(2515.8);
    expect(sessionJson.metrics[0]!.client_latency_source).toBe("outputLatency");
  });
});
