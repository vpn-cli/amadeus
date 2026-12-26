// Locked test of the verifier (run 20261227-0135-promptfix, subtask S3). Do not change it.
// The message layout of an LLM request: "system_end" (base 8c2aec2) and "before_user" (voice-v4),
// and the history cap of the call.
import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../../adapters/fakes/fake-vad.js";
import type { LlmMessage } from "../../adapters/types.js";
import { TurnTimer } from "../../metrics/turn-timer.js";
import { buildContextLines, buildSystemPromptWithTime, type ContextPlacement } from "../../pipeline/prompt.js";
import { DEFAULT_SESSION_CONFIG } from "../../session/config.js";
import { VirtualClock } from "../clock.js";
import { SessionRuntime } from "../session-runtime.js";
import { VirtualTimerScheduler } from "../timers.js";
import { estimateMessageTokens, InMemoryTurnStore } from "../turn-store.js";
import type { RuntimeExecutorContext, TurnToolContext } from "./context.js";
import { buildLlmMessages } from "./llm.js";

const TZ = "Asia/Kolkata";
const WALL = Date.parse("2026-01-15T10:00:00+05:30");
const BASE_PROMPT = "BASE PROMPT OF THE TEST";
const USER_TEXT = "Where is order 1042?";
const IDS = ["1042"];
const TOOL_MESSAGES: LlmMessage[] = [
  { role: "assistant", content: null, tool_calls: [{ id: "call-1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }] },
  { role: "tool", tool_call_id: "call-1", content: '{"found":true}' },
];

/** A history of 3 turns. Each turn has about 400 estimated tokens. */
function storeWithHistory(): InMemoryTurnStore {
  const store = new InMemoryTurnStore();
  for (let turnId = 1; turnId <= 3; turnId += 1) {
    store.upsertUserTurn(turnId, `Turn ${turnId} user ${"u".repeat(780)}`, turnId * 1000);
    const text = `Turn ${turnId} agent ${"a".repeat(780)}`;
    store.commitAgentTurn({
      turnId,
      text,
      ackText: "",
      replyText: text,
      playedMs: 1000,
      interrupted: false,
      heardEstimated: false,
      createdAt: turnId * 1000 + 500,
    });
  }
  return store;
}

function contextOf(options: {
  readonly store: InMemoryTurnStore;
  readonly contextPlacement?: ContextPlacement;
  readonly historyTokenCap?: number;
  readonly toolMessages?: LlmMessage[];
}): RuntimeExecutorContext {
  const clock = new VirtualClock(0, WALL);
  const toolContexts = new Map<number, TurnToolContext>();
  if (options.toolMessages !== undefined) {
    toolContexts.set(4, {
      messages: options.toolMessages,
      pendingCalls: new Map(),
      resultsByCallId: new Map(),
      preToolText: "",
      lastAssistantCalls: [],
      hasFollowUp: true,
    });
  }
  const state = { state: "THINKING", timezone: TZ, turnUserText: USER_TEXT, activeTurnId: 4 };
  return {
    sessionId: "sess-layout",
    config: DEFAULT_SESSION_CONFIG,
    clock,
    systemPrompt: BASE_PROMPT,
    turnStore: options.store,
    toolContexts,
    knownIdsByTurn: new Map(),
    getState: () => state,
    getKnownOrderIds: () => IDS,
    ...(options.contextPlacement !== undefined ? { contextPlacement: options.contextPlacement } : {}),
    ...(options.historyTokenCap !== undefined ? { historyTokenCap: options.historyTokenCap } : {}),
  } as unknown as RuntimeExecutorContext;
}

const historyUsers = (messages: readonly LlmMessage[]): string[] =>
  messages.filter((m) => m.role === "user" && m.content !== USER_TEXT).map((m) => (m.content ?? "").slice(0, 6));

describe("buildLlmMessages layout", () => {
  it("keeps the layout of base 8c2aec2 with no contextPlacement", () => {
    const store = storeWithHistory();
    const history = store.getLlmHistory();
    const messages = buildLlmMessages(contextOf({ store, toolMessages: TOOL_MESSAGES }), 4);
    expect(messages).toEqual([
      { role: "system", content: buildSystemPromptWithTime(BASE_PROMPT, TZ, WALL, IDS) },
      ...history,
      { role: "user", content: USER_TEXT },
      ...TOOL_MESSAGES,
    ]);
  });

  it("gives the same layout with contextPlacement system_end", () => {
    const store = storeWithHistory();
    const a = buildLlmMessages(contextOf({ store }), 4);
    const b = buildLlmMessages(contextOf({ store, contextPlacement: "system_end" }), 4);
    expect(b).toEqual(a);
  });

  it("puts the context lines in a system message after the history with before_user", () => {
    const store = storeWithHistory();
    const history = store.getLlmHistory();
    const messages = buildLlmMessages(contextOf({ store, contextPlacement: "before_user", toolMessages: TOOL_MESSAGES }), 4);
    expect(messages.map((m) => m.role)).toEqual([
      "system",
      ...history.map((m) => m.role),
      "system",
      "user",
      ...TOOL_MESSAGES.map((m) => m.role),
    ]);
    expect(messages[0]).toEqual({ role: "system", content: BASE_PROMPT });
    expect(messages[history.length + 1]).toEqual({ role: "system", content: buildContextLines(TZ, WALL, IDS) });
    expect(messages[history.length + 2]).toEqual({ role: "user", content: USER_TEXT });
    expect(messages.slice(1, history.length + 1)).toEqual(history);
    expect(messages.slice(history.length + 3)).toEqual(TOOL_MESSAGES);
  });

  it("drops the oldest turns with historyTokenCap 600, and keeps them with no cap (1500)", () => {
    const store = storeWithHistory();
    const full = store.getLlmHistory(100_000);
    const fullTokens = full.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    expect(fullTokens).toBeGreaterThan(600);
    expect(fullTokens).toBeLessThanOrEqual(1500);

    const capped = buildLlmMessages(contextOf({ store, contextPlacement: "before_user", historyTokenCap: 600 }), 4);
    const cappedHistory = capped.slice(1, capped.length - 2);
    expect(cappedHistory.reduce((sum, m) => sum + estimateMessageTokens(m), 0)).toBeLessThanOrEqual(600);
    expect(historyUsers(capped)).not.toContain("Turn 1");
    expect(historyUsers(capped)).toContain("Turn 3");

    const uncapped = buildLlmMessages(contextOf({ store }), 4);
    expect(historyUsers(uncapped)).toEqual(["Turn 1", "Turn 2", "Turn 3"]);
  });
});

describe("SessionRuntime with contextPlacement before_user", () => {
  it("sends the first request as [system, system, user]", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const llm = new FakeLlmAdapter({ scheduler, responses: [{ kind: "reply", text: "Hello.", latencyMs: 5 }] });
    const config = { ...DEFAULT_SESSION_CONFIG, llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!] };
    const sent: ServerJsonEvent[] = [];
    const silent = {
      level: "silent",
      child: () => silent,
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as FastifyBaseLogger;
    const runtime = new SessionRuntime({
      sessionId: "sess-before-user",
      config,
      clock,
      scheduler,
      logger: silent,
      vadAdapter: new FakeVadAdapter({ labels: [{ index: 1, startMs: 100, endMs: 300, text: "hello" }] }),
      sttAdapter: new FakeSttAdapter({ scheduler, turns: [{ text: "Hello there.", latencyMs: 5 }] }),
      llmAdapters: [llm],
      ttsAdapter: new FakeTtsAdapter({ scheduler, turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }] }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      systemPrompt: BASE_PROMPT,
      contextPlacement: "before_user",
      historyTokenCap: 600,
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (e) => sent.push(e),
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
    runtime.close();
    expect(sent.some((e) => e.type === "error")).toBe(false);
    expect(llm.recordedCalls.length).toBeGreaterThanOrEqual(1);
    const messages = llm.recordedCalls[0]!.messages;
    expect(messages.map((m) => m.role)).toEqual(["system", "system", "user"]);
    expect(messages[0]!.content).toBe(BASE_PROMPT);
    expect(messages[1]!.content!.startsWith("Current local time:")).toBe(true);
    expect(messages[2]!.content).toBe("Hello there.");
  });
});
