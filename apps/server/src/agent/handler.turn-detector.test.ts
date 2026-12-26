// The agent handler gives turnDetection of the adapter bundle to SessionRuntime
// (run 20261226-1012-turnrt, subtask S5). No test needs a key, and no test reads .env.
import { ServerJsonEventSchema, type ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeTurnDetectorAdapter } from "../adapters/fakes/fake-turn-detector.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { AgentAdaptersBundle } from "../adapters/factory.js";
import type { VadAdapter, VadSession } from "../adapters/types.js";
import { buildApp } from "../app.js";
import type { TimerScheduler } from "../runtime/timers.js";
import { DEFAULT_TURN_POLICY_CONFIG } from "../vad/turn-policy.js";
import { rawDataToUtf8 } from "../ws/raw-data.js";

const POLL_LIMIT_MS = 5000;

/** An inline VadAdapter: each probability call gives 0 (silence). */
function scriptedVad(): { readonly adapter: VadAdapter; readonly openCount: () => number } {
  let opens = 0;
  const adapter: VadAdapter = {
    name: "scripted-vad",
    open: async (): Promise<VadSession> => {
      opens += 1;
      return {
        probability: (): Promise<number> => Promise.resolve(0),
        reset: (): void => {},
        close: async (): Promise<void> => {},
      };
    },
  };
  return { adapter, openCount: () => opens };
}

function baseBundle(scheduler: TimerScheduler): AgentAdaptersBundle {
  return {
    vadAdapter: new FakeVadAdapter({ labels: [] }),
    sttAdapter: new FakeSttAdapter({ scheduler, defaultText: "Hello." }),
    llmAdapters: [new FakeLlmAdapter({ scheduler })],
    ttsAdapter: new FakeTtsAdapter({ scheduler }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
  };
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + POLL_LIMIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${POLL_LIMIT_MS} ms: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("agent handler with turnDetection in the adapter bundle", () => {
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

  /** Starts an agent call and waits for session_ready. */
  async function startCall(
    createAdapters: (ctx: { readonly scheduler: TimerScheduler }) => AgentAdaptersBundle,
  ): Promise<{ readonly ws: WebSocket; readonly events: ServerJsonEvent[] }> {
    const app = await buildApp({
      logger: false,
      voiceMode: "agent",
      agentOptions: { createAdapters },
    });
    apps.push(app);
    // POST /sessions with app.inject, not with fetch (lesson L-9).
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
    const events: ServerJsonEvent[] = [];
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        events.push(ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data))));
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
    await waitFor(() => events.some((e) => e.type === "session_ready"), "session_ready");
    return { ws, events };
  }

  async function closeCall(ws: WebSocket): Promise<void> {
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    ws.send(JSON.stringify({ type: "end_call" }));
    await closed;
  }

  it("opens the detector session 1 time at the call start and closes it 1 time at the call end", async () => {
    let detector: FakeTurnDetectorAdapter | null = null;
    const vad = scriptedVad();
    const { ws, events } = await startCall(({ scheduler }) => {
      detector = new FakeTurnDetectorAdapter({ scheduler });
      return {
        ...baseBundle(scheduler),
        turnDetection: {
          vadAdapter: vad.adapter,
          detector,
          policy: { ...DEFAULT_TURN_POLICY_CONFIG, completeSilenceMs: 256, incompleteSilenceMs: 1024 },
          scoreTimeoutMs: 300,
        },
      };
    });
    expect(events.find((e) => e.type === "session_ready")).toBeDefined();
    expect(detector).not.toBeNull();
    const fake = detector as unknown as FakeTurnDetectorAdapter;
    expect(fake.sessions).toHaveLength(1);
    // The VAD of turnDetection is the VAD of the call.
    expect(vad.openCount()).toBe(1);

    await closeCall(ws);
    await waitFor(() => fake.sessions[0]!.closeCount > 0, "close of the detector session");
    expect(fake.sessions[0]!.closeCount).toBe(1);
    expect(fake.sessions).toHaveLength(1);
  });

  it("a bundle with no turnDetection opens no detector session", async () => {
    let detector: FakeTurnDetectorAdapter | null = null;
    const vad = scriptedVad();
    const { ws, events } = await startCall(({ scheduler }) => {
      // The detector is made, but the bundle does not give it to the runtime.
      detector = new FakeTurnDetectorAdapter({ scheduler });
      return baseBundle(scheduler);
    });
    expect(events.find((e) => e.type === "session_ready")).toBeDefined();
    const fake = detector as unknown as FakeTurnDetectorAdapter;
    expect(fake.sessions).toHaveLength(0);
    expect(vad.openCount()).toBe(0);
    await closeCall(ws);
    expect(fake.sessions).toHaveLength(0);
  });
});
