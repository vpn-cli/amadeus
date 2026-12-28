import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { selectSystemPrompt } from "../pipeline/prompt.js";
import { VirtualClock } from "../runtime/clock.js";
import { SessionRuntime } from "../runtime/session-runtime.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore } from "../runtime/turn-store.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import type { HelpRetriever } from "./help/retriever.js";
import { AppToolExecutor } from "./registry.js";

// Locked test of the verifier (run 20261225-0434-helpkb, subtask S4). Do not change it.

const RETURN_ARTICLE = {
  id: "return-window",
  title: "Return window for an item",
  body: "You can return an item in 10 days after the delivery.",
};

const stubRetriever: HelpRetriever = {
  name: "stub",
  async search(query, options) {
    if (options.signal.aborted) {
      throw new Error("stub search aborted");
    }
    return query.includes("return") ? [{ article: RETURN_ARTICLE, score: 1 }] : [];
  },
};

async function runHelpTurn(callId: string, query: string, userText = "How do I return an item?") {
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
        preToolText: "",
        calls: [{ id: callId, name: "search_help", argumentsJson: JSON.stringify({ query }) }],
        latencyMs: 5,
      },
      { kind: "reply", text: "You can return it in 10 days.", latencyMs: 5 },
    ],
  });

  const config = {
    ...DEFAULT_SESSION_CONFIG,
    llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
  };
  const helpPrompt = selectSystemPrompt({ helpSearch: true }).systemPrompt;
  const runtime = new SessionRuntime({
    sessionId: `sess-verify-${callId}`,
    config,
    clock,
    scheduler,
    logger,
    vadAdapter: new FakeVadAdapter({
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "help" }],
    }),
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: [{ text: userText, latencyMs: 5 }],
    }),
    llmAdapters: [llm],
    ttsAdapter: new FakeTtsAdapter({
      scheduler,
      turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
    }),
    toolExecutor: new AppToolExecutor({ helpRetriever: stubRetriever }),
    systemPrompt: helpPrompt,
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
  for (let step = 0; step < 20; step += 1) {
    scheduler.advanceBy(10);
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  }
  return { llm, turnStore, sentJson, runtime, scheduler, helpPrompt };
}

const systemText = (messages: readonly { role: string; content: string | null }[]): string =>
  messages.find((m) => m.role === "system")?.content ?? "";

describe("verify S4: a turn with search_help", () => {
  it("gives the found result of search_help to LLM request 2 (criteria a to g)", async () => {
    const { llm, turnStore, sentJson, runtime, scheduler, helpPrompt } = await runHelpTurn(
      "call_help_1",
      "return an item",
    );
    // (a)
    expect(llm.recordedCalls).toHaveLength(2);
    // (b)
    expect(llm.recordedCalls[0]!.tools.map((t) => t.name)).toEqual(["get_order_status", "search_help"]);
    // (c)
    const content = JSON.stringify({
      found: true,
      query: "return an item",
      articles: [
        {
          ref: "return-window",
          title: "Return window for an item",
          text: "You can return an item in 10 days after the delivery.",
        },
      ],
    });
    expect(llm.recordedCalls[1]!.messages).toContainEqual({
      role: "tool",
      tool_call_id: "call_help_1",
      content,
    });
    // (d)
    expect(systemText(llm.recordedCalls[0]!.messages).startsWith(`${helpPrompt}\n\nCurrent local time:`)).toBe(true);
    // (e)
    expect(systemText(llm.recordedCalls[1]!.messages)).not.toContain("Order numbers mentioned in this call");
    // (f)
    expect(turnStore.errors).toEqual([]);
    expect(sentJson.some((e) => e.type === "error")).toBe(false);
    expect(turnStore.toolCalls[0]?.name).toBe("search_help");
    expect(turnStore.toolCalls[0]?.ok).toBe(true);
    expect(turnStore.toolCalls[0]?.resultJson).toBe(content);
    // (g)
    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("gives the not_found result of search_help to LLM request 2 with no error", async () => {
    const { llm, turnStore, sentJson, runtime, scheduler } = await runHelpTurn(
      "call_help_2",
      "gift cards",
      "Do you sell gift cards?",
    );
    expect(llm.recordedCalls).toHaveLength(2);
    expect(llm.recordedCalls[1]!.messages).toContainEqual({
      role: "tool",
      tool_call_id: "call_help_2",
      content: JSON.stringify({
        found: false,
        query: "gift cards",
        status: "not_found",
        message: "No help article matches this question.",
      }),
    });
    expect(turnStore.errors).toEqual([]);
    expect(sentJson.some((e) => e.type === "error")).toBe(false);
    expect(turnStore.toolCalls[0]?.ok).toBe(true);
    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });
});
