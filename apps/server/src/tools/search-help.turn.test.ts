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
import { loadHelpCorpus } from "./help/corpus.js";
import { createLexicalHelpRetriever } from "./help/lexical-retriever.js";
import type { HelpRetriever } from "./help/retriever.js";
import { AppToolExecutor } from "./registry.js";

const RETURN_WINDOW_ARTICLE = {
  id: "return-window",
  title: "Return window for an item",
  body: "You can return an item in 10 days after the delivery.",
};

/** A stub retriever: it finds the return article for a query with "return", and nothing for other queries. */
const helpRetriever: HelpRetriever = {
  name: "stub-return",
  async search(query, options) {
    if (options.signal.aborted) {
      throw new Error("stub-return search aborted");
    }
    return query.includes("return") ? [{ article: RETURN_WINDOW_ARTICLE, score: 1 }] : [];
  },
};

const silentLogger = (): FastifyBaseLogger => {
  const logger = {
    level: "silent",
    child: () => logger,
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  return logger as unknown as FastifyBaseLogger;
};

interface SearchHelpTurnOptions {
  /** The final text of the user turn. */
  readonly userText?: string;
  readonly makeRetriever?: (scheduler: VirtualTimerScheduler) => HelpRetriever;
  /** The virtual time after the user turn, in steps of 10 ms. */
  readonly steps?: number;
}

/** Runs 1 turn in which the fake LLM calls search_help, then replies. */
async function runSearchHelpTurn(callId: string, argumentsJson: string, options: SearchHelpTurnOptions = {}) {
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const turnStore = new InMemoryTurnStore();
  const sentJson: ServerJsonEvent[] = [];

  const llm = new FakeLlmAdapter({
    scheduler,
    responses: [
      {
        kind: "tool_call",
        preToolText: "",
        calls: [{ id: callId, name: "search_help", argumentsJson }],
        latencyMs: 5,
      },
      { kind: "reply", text: "You can return it within 10 days.", latencyMs: 5 },
    ],
  });

  const config = {
    ...DEFAULT_SESSION_CONFIG,
    llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
  };
  const helpSystemPrompt = selectSystemPrompt({ helpSearch: true }).systemPrompt;
  const runtime = new SessionRuntime({
    sessionId: `sess-search-help-${callId}`,
    config,
    clock,
    scheduler,
    logger: silentLogger(),
    vadAdapter: new FakeVadAdapter({
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "return" }],
    }),
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: [{ text: options.userText ?? "How do I return an item?", latencyMs: 5 }],
    }),
    llmAdapters: [llm],
    ttsAdapter: new FakeTtsAdapter({
      scheduler,
      turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
    }),
    toolExecutor: new AppToolExecutor({
      helpRetriever: options.makeRetriever?.(scheduler) ?? helpRetriever,
    }),
    systemPrompt: helpSystemPrompt,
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
  for (let step = 0; step < (options.steps ?? 20); step += 1) {
    scheduler.advanceBy(10);
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  }
  return { llm, turnStore, sentJson, runtime, scheduler, helpSystemPrompt };
}

const systemMessageOf = (
  messages: readonly { role: string; content: string | null }[],
): string => messages.find((m) => m.role === "system")?.content ?? "";

describe("search_help in a SessionRuntime turn", () => {
  it("runs a turn that calls search_help and gives the tool result to the next LLM request", async () => {
    const { llm, turnStore, sentJson, runtime, scheduler, helpSystemPrompt } =
      await runSearchHelpTurn("call_help_1", JSON.stringify({ query: "return an item" }));

    // (a) The LLM got 2 requests.
    expect(llm.recordedCalls).toHaveLength(2);
    // (b) Request 1 has the order tool and search_help.
    expect(llm.recordedCalls[0]!.tools.map((t) => t.name)).toEqual([
      "get_order_status",
      "search_help",
    ]);
    // (c) Request 2 has the tool result of search_help.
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
    // (d) The system message starts with the help-on prompt, a blank line and the time line.
    expect(
      systemMessageOf(llm.recordedCalls[0]!.messages).startsWith(
        `${helpSystemPrompt}\n\nCurrent local time:`,
      ),
    ).toBe(true);
    // (e) The ref of the article is not read as an order number.
    expect(systemMessageOf(llm.recordedCalls[1]!.messages)).not.toContain(
      "Order numbers mentioned in this call",
    );
    // (f) No error, and tool call 1 is search_help with ok true.
    expect(turnStore.errors).toEqual([]);
    expect(sentJson.some((e) => e.type === "error")).toBe(false);
    expect(turnStore.toolCalls[0]?.name).toBe("search_help");
    expect(turnStore.toolCalls[0]?.ok).toBe(true);
    // (g) No live timer after the close.
    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("gives a not_found result of search_help to the next LLM request with no error", async () => {
    const { llm, turnStore, sentJson, runtime, scheduler } = await runSearchHelpTurn(
      "call_help_2",
      JSON.stringify({ query: "gift cards" }),
      { userText: "Do you sell gift cards?" },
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
    expect(turnStore.toolCalls[0]?.name).toBe("search_help");
    expect(turnStore.toolCalls[0]?.ok).toBe(true);
    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("finds the article of the live call of 2026-12-28 with the final text of the user turn", async () => {
    const { llm, turnStore, runtime, scheduler } = await runSearchHelpTurn(
      "call_help_3",
      JSON.stringify({ query: "delivery time" }),
      {
        userText: "How long does delivery take?",
        makeRetriever: () => createLexicalHelpRetriever(loadHelpCorpus().articles),
      },
    );

    expect(llm.recordedCalls).toHaveLength(2);
    const toolMessage = llm.recordedCalls[1]!.messages.find((m) => m.tool_call_id === "call_help_3");
    expect(JSON.parse(toolMessage?.content ?? "null")).toMatchObject({
      found: true,
      query: "How long does delivery take?",
      articles: [{ ref: "delivery-time" }],
    });
    // The stored row shows the 2 texts: the query of the model, and the text that matched.
    expect(turnStore.toolCalls).toHaveLength(1);
    expect(turnStore.toolCalls[0]!.argsJson).toBe('{"query":"delivery time"}');
    expect(turnStore.toolCalls[0]!.resultJson).toBe(toolMessage?.content);
    expect(turnStore.toolCalls[0]!.ok).toBe(true);
    expect(turnStore.errors).toEqual([]);
    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("gives the 2 searches the one time limit of the tool", async () => {
    // Each search takes 2 s, and the limit of the tool is 3 s.
    const queries: string[] = [];
    const makeRetriever = (scheduler: VirtualTimerScheduler): HelpRetriever => ({
      name: "slow",
      search(query) {
        queries.push(query);
        return new Promise((resolve) => {
          scheduler.schedule(2000, () => resolve([]));
        });
      },
    });
    const { turnStore, runtime } = await runSearchHelpTurn(
      "call_help_4",
      JSON.stringify({ query: "delivery time" }),
      { userText: "How long does delivery take?", makeRetriever, steps: 350 },
    );

    expect(DEFAULT_SESSION_CONFIG.toolMs).toBe(3000);
    expect(queries).toEqual(["delivery time", "How long does delivery take?"]);
    expect(turnStore.toolCalls).toHaveLength(1);
    expect(turnStore.toolCalls[0]!.ok).toBe(false);
    expect(turnStore.toolCalls[0]!.durationMs).toBe(3000);
    runtime.close();
  });
});
