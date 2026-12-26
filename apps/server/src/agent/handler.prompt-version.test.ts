// Locked test of the verifier (run 20261227-0135-promptfix, subtask S4). Do not change it.
// The agent handler gives contextPlacement and historyTokenCap of the adapter bundle to the call.
import { ServerJsonEventSchema, type ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { buildApp } from "../app.js";
import { rawDataToUtf8 } from "../ws/raw-data.js";

function attachWsRecorder(ws: WebSocket) {
  const jsonEvents: ServerJsonEvent[] = [];
  const waiters: Array<{ predicate: () => boolean; resolve: () => void }> = [];
  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      return;
    }
    jsonEvents.push(ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data))));
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!.predicate()) {
        waiters[i]!.resolve();
        waiters.splice(i, 1);
      }
    }
  });
  const closePromise = new Promise<number>((resolve) => {
    ws.once("close", (code) => resolve(code));
  });
  return {
    jsonEvents,
    closePromise,
    waitFor(predicate: () => boolean): Promise<void> {
      if (predicate()) {
        return Promise.resolve();
      }
      return new Promise((resolve) => waiters.push({ predicate, resolve }));
    },
  };
}

describe("agent handler with the request layout of the adapter bundle", () => {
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

  it("sends the context lines in a second system message with contextPlacement before_user", async () => {
    const llms: FakeLlmAdapter[] = [];
    const app = await buildApp({
      logger: false,
      voiceMode: "agent",
      databasePath: ":memory:",
      agentOptions: {
        createAdapters: ({ scheduler }) => {
          const llm = new FakeLlmAdapter({
            scheduler,
            responses: [{ kind: "reply", text: "Hi human.", latencyMs: 10 }],
          });
          llms.push(llm);
          return {
            vadAdapter: new FakeVadAdapter({
              labels: [{ index: 1, startMs: 100, endMs: 300, text: "hi" }],
            }),
            sttAdapter: new FakeSttAdapter({
              scheduler,
              turns: [{ text: "Hello agent", latencyMs: 10 }],
            }),
            llmAdapters: [llm],
            ttsAdapter: new FakeTtsAdapter({
              scheduler,
              turns: [{ durationMs: 60, firstAudioLatencyMs: 10 }],
            }),
            toolExecutor: new FakeToolExecutor({ scheduler }),
            systemPrompt: "PROMPT-V4-TEST",
            promptVersion: "voice-v4",
            contextPlacement: "before_user",
            historyTokenCap: 600,
          };
        },
      },
    });
    apps.push(app);

    const created = await app.inject({
      method: "POST",
      url: "/sessions",
      payload: { mode: "agent" },
    });
    expect(created.statusCode).toBe(201);
    const { session_id } = created.json<{ session_id: string }>();

    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const ws = new WebSocket(
      `${baseUrl.replace(/^http/i, "ws")}/ws/voice?session_id=${encodeURIComponent(session_id)}`,
    );
    sockets.push(ws);
    const rec = attachWsRecorder(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await rec.waitFor(() => rec.jsonEvents.some((e) => e.type === "session_ready"));

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 45; i += 1) {
      ws.send(frame, { binary: true });
    }
    await rec.waitFor(() => rec.jsonEvents.some((e) => e.type === "agent_audio_end"));

    ws.send(JSON.stringify({ type: "end_call" }));
    expect(await rec.closePromise).toBe(1000);
    expect(rec.jsonEvents.some((e) => e.type === "error")).toBe(false);

    expect(llms).toHaveLength(1);
    const request = llms[0]!.recordedCalls[0]!;
    expect(request.messages.map((m) => m.role)).toEqual(["system", "system", "user"]);
    expect(request.messages[0]!.content).toBe("PROMPT-V4-TEST");
    expect(request.messages[1]!.content!.startsWith("Current local time:")).toBe(true);
  });
});
