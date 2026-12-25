import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { AppToolExecutor } from "../tools/registry.js";
import { VirtualClock } from "./clock.js";
import { SessionRuntime } from "./session-runtime.js";
import { VirtualTimerScheduler } from "./timers.js";
import { InMemoryTurnStore } from "./turn-store.js";

/** Case T3 of rule G29: the recorded token stream of a short reaction, a lead-in sentence and a tool call. */
const T3_TOKENS = ["No", " worries", "!", " Let", " me", " pull", " that", " up", " for", " you", ".", "\n\n"];

describe("lead-in tool turn in SessionRuntime (G29)", () => {
  it("runs the tool when a short reaction and a lead-in sentence come before the tool call", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const turnStore = new InMemoryTurnStore();
    const sentJson: ServerJsonEvent[] = [];
    const logger = {
      level: "silent",
      child: () => logger,
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as FastifyBaseLogger;

    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [
        {
          kind: "tool_call",
          preToolTokens: T3_TOKENS,
          calls: [
            {
              id: "call_lead_in",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "Order 1042 arrives tomorrow by 6 PM.",
          latencyMs: 5,
        },
      ],
    });

    const config = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };
    const runtime = new SessionRuntime({
      sessionId: "sess-lead-in-tool",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [{ index: 1, startMs: 100, endMs: 300, text: "order" }],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "Where is order 1042?", latencyMs: 5 }],
      }),
      llmAdapters: [llm],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [
          { durationMs: 40, firstAudioLatencyMs: 5 },
          { durationMs: 40, firstAudioLatencyMs: 5 },
        ],
      }),
      toolExecutor: new AppToolExecutor(),
      clipSource: new ToneClipSource(config.clips),
      turnStore,
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => sentJson.push(ev),
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
    });

    runtime.startSession("UTC", 1);
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }

    const frame = new Uint8Array(640);
    for (let seq = 0; seq <= 46; seq += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }

    for (let step = 0; step < 300; step += 1) {
      scheduler.advanceBy(10);
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
    }

    expect(llm.recordedCalls).toHaveLength(2);
    const followUp = llm.recordedCalls[1]!.messages;
    expect(followUp.filter((m) => m.role === "tool")).toHaveLength(1);
    expect(followUp.find((m) => m.role === "tool")).toMatchObject({
      role: "tool",
      tool_call_id: "call_lead_in",
    });
    expect(
      sentJson.some(
        (e) => e.type === "agent_text" && e.text === "No worries! Let me pull that up for you.",
      ),
    ).toBe(true);
    expect(
      sentJson.some(
        (e) => e.type === "agent_text" && e.text === "Order 1042 arrives tomorrow by 6 PM.",
      ),
    ).toBe(true);
    expect(turnStore.errors.filter((e) => e.code === "tool_call_after_reply_text")).toEqual([]);
    expect(turnStore.errors).toEqual([]);
    expect(turnStore.toolCalls[0]?.ok).toBe(true);
    expect(sentJson.some((e) => e.type === "error")).toBe(false);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });
});
