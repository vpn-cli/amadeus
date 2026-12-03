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
import type { AgentSessionHandle } from "./agent/handler.js";
import { buildApp } from "./app.js";
import { rawDataToUtf8 } from "./ws/raw-data.js";

describe("WS drop persistence integration", () => {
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

  it("marks session ended with ws_drop and flushes the open turn as aborted when socket drops mid-turn", async () => {
    let sessionHandle: AgentSessionHandle | null = null;

    const app = await buildApp({
      logger: false,
      voiceMode: "agent",
      agentOptions: {
        createAdapters: ({ scheduler }) => ({
          vadAdapter: new FakeVadAdapter({
            labels: [{ index: 1, startMs: 40, endMs: 320, text: "Drop test" }],
          }),
          sttAdapter: new FakeSttAdapter({
            scheduler,
            turns: [{ text: "Tell me a long story", latencyMs: 10 }],
          }),
          llmAdapters: [
            new FakeLlmAdapter({
              scheduler,
              responses: [
                {
                  kind: "reply",
                  text: "Once upon a time there was a very long story.",
                  latencyMs: 500,
                },
              ],
            }),
          ],
          ttsAdapter: new FakeTtsAdapter({
            scheduler,
            turns: [{ durationMs: 200, firstAudioLatencyMs: 20 }],
          }),
          toolExecutor: new FakeToolExecutor({ scheduler }),
        }),
        onSessionCreated: (handle) => {
          sessionHandle = handle;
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

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        return;
      }
      events.push(ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data))));
      notify();
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
    );
    await waitFor(() => events.some((e) => e.type === "session_ready"));

    const silenceFrame = new Uint8Array(640);
    for (let i = 0; i < 50; i += 1) {
      ws.send(silenceFrame, { binary: true });
    }

    // Wait until turn 1 enters THINKING (user turn is open, LLM response delayed 500 ms)
    await waitFor(
      () =>
        events.some((e) => e.type === "transcript_final") &&
        events.some((e) => e.type === "state" && e.state === "THINKING"),
    );

    // Drop the WebSocket mid-turn
    ws.terminate();
    await new Promise<void>((resolve) => {
      const check = () => {
        if (sessionHandle?.runtime.isClosed) {
          resolve();
          return;
        }
        setTimeout(check, 10);
      };
      check();
    });

    const res = await fetch(`${baseUrl}/sessions/${session_id}`);
    expect(res.status).toBe(200);
    const body = GetSessionResponseSchema.parse(await res.json());

    expect(body.session.ended_at).not.toBeNull();
    expect(body.session.end_reason).toBe("ws_drop");
    expect(body.transcript).toHaveLength(1);
    expect(body.transcript[0]!.role).toBe("user");
    expect(body.transcript[0]!.text).toBe("Tell me a long story");
    expect(body.metrics).toHaveLength(1);
    expect(body.metrics[0]!.turn_id).toBe(1);
    expect(body.metrics[0]!.outcome).toBe("aborted");
  });
});
