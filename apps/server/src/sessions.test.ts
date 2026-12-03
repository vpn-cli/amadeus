import {
  GetSessionResponseSchema,
  ServerJsonEventSchema,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "./adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "./adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "./adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "./adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "./adapters/fakes/fake-vad.js";
import { buildApp } from "./app.js";
import { rawDataToUtf8 } from "./ws/raw-data.js";

describe("GET /sessions/:id API", () => {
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

  it("returns 400 for malformed session ids and 404 for unknown or unstarted sessions", async () => {
    const app = await buildApp({ logger: false, voiceMode: "agent" });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

    // Malformed IDs -> 400
    for (const badId of ["not-a-uuid", "123", "abc_def"]) {
      const res = await fetch(`${baseUrl}/sessions/${badId}`);
      expect(res.status).toBe(400);
    }

    // Unknown valid UUID -> 404
    const unknownRes = await fetch(
      `${baseUrl}/sessions/00000000-0000-4000-8000-000000000000`,
    );
    expect(unknownRes.status).toBe(404);

    // Session created via POST /sessions without session_start -> 404
    const createRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "agent" }),
    });
    expect(createRes.status).toBe(201);
    const { session_id } = (await createRes.json()) as { session_id: string };

    const unstartedRes = await fetch(`${baseUrl}/sessions/${session_id}`);
    expect(unstartedRes.status).toBe(404);
  });

  it("returns 200 with persisted transcript and metrics for an ended session", async () => {
    const app = await buildApp({
      logger: false,
      voiceMode: "agent",
      agentOptions: {
        createAdapters: ({ scheduler }) => ({
          vadAdapter: new FakeVadAdapter({
            labels: [{ index: 1, startMs: 40, endMs: 320, text: "Hello" }],
          }),
          sttAdapter: new FakeSttAdapter({
            scheduler,
            turns: [{ text: "Hello agent", latencyMs: 10 }],
          }),
          llmAdapters: [
            new FakeLlmAdapter({
              scheduler,
              responses: [
                {
                  kind: "reply",
                  text: "Hello human, how can I help?",
                  latencyMs: 10,
                },
              ],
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
    expect(createRes.status).toBe(201);
    const { session_id } = (await createRes.json()) as { session_id: string };

    const ws = new WebSocket(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(session_id)}`,
    );
    sockets.push(ws);

    const events: ServerJsonEvent[] = [];
    const waiters: Array<() => void> = [];
    const notify = () => {
      for (const resolve of waiters.splice(0)) {
        resolve();
      }
    };
    const waitFor = async (predicate: () => boolean) => {
      while (!predicate()) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    };

    const closePromise = new Promise<{ code: number }>((resolve) => {
      ws.once("close", (code) => resolve({ code }));
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        return;
      }
      const ev = ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data)));
      events.push(ev);
      if (ev.type === "agent_audio_end") {
        ws.send(
          JSON.stringify({
            type: "playback_done",
            turn_id: ev.turn_id,
            played_ms: ev.total_bytes / 48,
          }),
        );
      }
      notify();
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "Asia/Kolkata",
        protocol_version: 1,
      }),
    );
    await waitFor(() => events.some((e) => e.type === "session_ready"));

    const silenceFrame = new Uint8Array(640);
    for (let i = 0; i < 50; i += 1) {
      ws.send(silenceFrame, { binary: true });
    }

    await waitFor(() => events.some((e) => e.type === "turn_metrics"));

    // Live GET before end_call returns 200 with ended_at = null
    const liveRes = await fetch(`${baseUrl}/sessions/${session_id}`);
    expect(liveRes.status).toBe(200);
    const liveBody = GetSessionResponseSchema.parse(await liveRes.json());
    expect(liveBody.session.ended_at).toBeNull();
    expect(liveBody.transcript).toHaveLength(2);
    expect(liveBody.metrics).toHaveLength(1);

    // End call cleanly
    ws.send(JSON.stringify({ type: "end_call" }));
    const closed = await closePromise;
    expect(closed.code).toBe(1000);

    // Ended session still returns 200 from SQLite
    const endedRes = await fetch(`${baseUrl}/sessions/${session_id}`);
    expect(endedRes.status).toBe(200);
    const endedBody = GetSessionResponseSchema.parse(await endedRes.json());
    expect(endedBody.session.id).toBe(session_id);
    expect(endedBody.session.ended_at).not.toBeNull();
    expect(endedBody.session.end_reason).toBe("user_end_call");
    expect(endedBody.session.timezone).toBe("Asia/Kolkata");
    expect(endedBody.session.config.mode).toBe("agent");
    expect(endedBody.transcript.map((t) => [t.role, t.text])).toEqual([
      ["user", "Hello agent"],
      ["agent", "Hello human, how can I help?"],
    ]);
    expect(endedBody.metrics).toHaveLength(1);
    expect(endedBody.metrics[0]!.outcome).toBe("ok");
    expect(endedBody.errors).toEqual([]);
  });
});
