// Rule G32 (finding F5 of the review of PR #107): after a closing reply, the server keeps the
// socket open for the close grace, so client_turn_metrics of the last turn arrives and is saved.
import {
  ServerJsonEventSchema,
  decodeAgentAudioFrame,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { buildApp } from "../app.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "../ws/raw-data.js";

function attachRecorder(ws: WebSocket) {
  const jsonEvents: ServerJsonEvent[] = [];
  const binaryFrames: Uint8Array[] = [];
  const waiters: Array<{ readonly predicate: () => boolean; readonly resolve: () => void }> = [];
  const check = (): void => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!.predicate()) {
        waiters[i]!.resolve();
        waiters.splice(i, 1);
      }
    }
  };
  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      binaryFrames.push(rawDataToUint8Array(data));
      return;
    }
    jsonEvents.push(ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data))));
    check();
  });
  const closePromise = new Promise<{ readonly code: number; readonly at: number }>((resolve) => {
    ws.once("close", (code) => resolve({ code, at: performance.now() }));
  });
  return {
    jsonEvents,
    binaryFrames,
    closePromise,
    waitFor(predicate: () => boolean): Promise<void> {
      if (predicate()) return Promise.resolve();
      return new Promise((resolve) => waiters.push({ predicate, resolve }));
    },
  };
}

describe("close grace after a closing reply (G32, F5)", () => {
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

  it("saves client_turn_metrics of the closing turn, then ends the call with user_end_call and no end_call", async () => {
    const app = await buildApp({
      logger: false,
      voiceMode: "agent",
      databasePath: ":memory:",
      agentOptions: {
        createAdapters: ({ scheduler }) => ({
          vadAdapter: new FakeVadAdapter({
            labels: [{ index: 1, startMs: 100, endMs: 300, text: "thanks that's all" }],
          }),
          sttAdapter: new FakeSttAdapter({
            scheduler,
            turns: [{ text: "Thanks, that's all.", latencyMs: 10 }],
          }),
          llmAdapters: [
            new FakeLlmAdapter({
              scheduler,
              responses: [{ kind: "reply", text: "You are welcome. Have a great day.", latencyMs: 10 }],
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

    const createRes = await app.inject({ method: "POST", url: "/sessions", payload: { mode: "agent" } });
    expect(createRes.statusCode).toBe(201);
    const { session_id } = createRes.json<{ session_id: string }>();

    const ws = new WebSocket(`${wsUrl}/ws/voice?session_id=${encodeURIComponent(session_id)}`);
    sockets.push(ws);
    const rec = attachRecorder(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await rec.waitFor(() => rec.jsonEvents.some((e) => e.type === "session_ready"));

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 45; i += 1) {
      ws.send(frame, { binary: true });
    }

    await rec.waitFor(() => rec.jsonEvents.some((e) => e.type === "agent_audio_end"));
    const audioEnd = rec.jsonEvents.find((e) => e.type === "agent_audio_end");
    if (audioEnd?.type !== "agent_audio_end") throw new Error("no agent_audio_end");
    const rxBytes = rec.binaryFrames.reduce((sum, f) => sum + decodeAgentAudioFrame(f).pcm24k.byteLength, 0);
    const playbackDoneAt = performance.now();
    ws.send(JSON.stringify({ type: "playback_done", turn_id: audioEnd.turn_id, played_ms: rxBytes / 48 }));

    await rec.waitFor(() => rec.jsonEvents.some((e) => e.type === "turn_metrics"));
    const metricsEvent = rec.jsonEvents.find((e) => e.type === "turn_metrics");
    if (metricsEvent?.type !== "turn_metrics") throw new Error("no turn_metrics");
    expect(rec.jsonEvents.some((e) => e.type === "call_ended")).toBe(false);
    ws.send(
      JSON.stringify({
        type: "client_turn_metrics",
        turn_id: metricsEvent.turn_id,
        total_client_ms: 2515.8,
        client_latency_source: "outputLatency",
      }),
    );

    // No end_call from the client: the server closes the socket after the grace.
    const closed = await rec.closePromise;
    expect(closed.code).toBe(1000);
    expect(closed.at - playbackDoneAt).toBeGreaterThanOrEqual(DEFAULT_SESSION_CONFIG.goodbyeCloseGraceMs - 5);
    expect(rec.jsonEvents.filter((e) => e.type === "call_ended")).toEqual([
      { type: "call_ended", reason: "user_end_call" },
    ]);
    expect(rec.jsonEvents.filter((e) => e.type === "state").map((e) => (e.type === "state" ? e.state : null))).toEqual([
      "LISTENING",
      "THINKING",
      "SPEAKING",
      "LISTENING",
      "ENDED",
    ]);

    const sessionRes = await app.inject({ method: "GET", url: `/sessions/${encodeURIComponent(session_id)}` });
    expect(sessionRes.statusCode).toBe(200);
    const sessionJson = sessionRes.json<{
      session: { end_reason: string | null };
      metrics: Array<{ turn_id: number; total_client_ms: number | null; client_latency_source: string | null }>;
    }>();
    expect(sessionJson.session.end_reason).toBe("user_end_call");
    expect(sessionJson.metrics).toHaveLength(1);
    expect(sessionJson.metrics[0]!.turn_id).toBe(metricsEvent.turn_id);
    expect(sessionJson.metrics[0]!.total_client_ms).toBe(2515.8);
    expect(sessionJson.metrics[0]!.client_latency_source).toBe("outputLatency");
  });
});
