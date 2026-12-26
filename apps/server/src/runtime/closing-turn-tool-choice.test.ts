import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { detectClosingTurn } from "../pipeline/closing-turn.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { AppToolExecutor } from "../tools/registry.js";
import { VirtualClock } from "./clock.js";
import { resolveTurnToolChoice } from "./executors/llm.js";
import { SessionRuntime } from "./session-runtime.js";
import { VirtualTimerScheduler } from "./timers.js";
import { InMemoryTurnStore } from "./turn-store.js";

const GOODBYE = "Perfect, thanks for checking order 1089. Bye!";

describe("detectClosingTurn (G28)", () => {
  it.each([
    GOODBYE,
    "Thanks. That's all.",
    "That\u2019s all, goodbye.",
    "Have a nice day.",
    "Okay, take care.",
    "See you later.",
  ])("is true for %j", (text) => {
    expect(detectClosingTurn(text)).toBe(true);
  });

  it.each([
    "Where is order 1089?",
    "Bye for now, but where is order 1089?",
    "Check order 1089.",
    "I want to buy a keyboard.",
    "",
  ])("is false for %j", (text) => {
    expect(detectClosingTurn(text)).toBe(false);
  });

  it("changes a left single quotation mark to an apostrophe", () => {
    expect(detectClosingTurn("That\u2018s all.")).toBe(true);
  });

  it("accepts each rule phrase with no difference of case and with several white-space characters", () => {
    for (const text of [
      "BYE.",
      "Goodbye.",
      "Good \t bye.",
      "See  you.",
      "Take\ncare.",
      "That's   all.",
      "That is all.",
      "That will  be all.",
      "Have a good day.",
      "Have a nice one.",
      "Have a great evening.",
      "Have a good night.",
      "Have a nice weekend.",
    ]) {
      expect(detectClosingTurn(text), text).toBe(true);
    }
  });

  it("needs word boundaries", () => {
    expect(detectClosingTurn("I want to bypass the queue.")).toBe(false);
    expect(detectClosingTurn("Have a nice daydream.")).toBe(false);
  });
});

describe("resolveTurnToolChoice with rule G28", () => {
  const first = { isFollowUp: false, hasTools: true } as const;

  it("gives auto for the goodbye text with the known ID 1089", () => {
    expect(resolveTurnToolChoice({ ...first, turnUserText: GOODBYE, knownOrderIds: ["1089"] })).toBe("auto");
  });

  it("gives required for Where is order 1089?", () => {
    expect(resolveTurnToolChoice({ ...first, turnUserText: "Where is order 1089?", knownOrderIds: [] })).toBe(
      "required",
    );
  });

  it("gives required for a check again request with 1 known ID, and auto with 0 or 2 known IDs", () => {
    const text = "Can you check my order again?";
    expect(resolveTurnToolChoice({ ...first, turnUserText: text, knownOrderIds: ["1089"] })).toBe("required");
    expect(resolveTurnToolChoice({ ...first, turnUserText: text, knownOrderIds: [] })).toBe("auto");
    expect(resolveTurnToolChoice({ ...first, turnUserText: text, knownOrderIds: ["1089", "1042"] })).toBe("auto");
  });

  it("gives auto for a follow-up request and with no tools", () => {
    expect(
      resolveTurnToolChoice({ isFollowUp: true, hasTools: true, turnUserText: "Where is order 1089?", knownOrderIds: [] }),
    ).toBe("auto");
    expect(
      resolveTurnToolChoice({ isFollowUp: false, hasTools: false, turnUserText: GOODBYE, knownOrderIds: ["1089"] }),
    ).toBe("auto");
  });
});

async function runOneTurn(userText: string, responses: readonly ScriptedLlmResponse[]): Promise<FakeLlmAdapter> {
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const logger = {
    level: "silent",
    child: () => logger,
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  } as unknown as FastifyBaseLogger;

  const llm = new FakeLlmAdapter({ scheduler, responses: [...responses] });
  const config = {
    ...DEFAULT_SESSION_CONFIG,
    llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
  };
  const runtime = new SessionRuntime({
    sessionId: "sess-closing-turn",
    config,
    clock,
    scheduler,
    logger,
    vadAdapter: new FakeVadAdapter({
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "order" }],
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
    toolExecutor: new AppToolExecutor(),
    clipSource: new ToneClipSource(config.clips),
    turnStore: new InMemoryTurnStore(),
    turnTimer: new TurnTimer(),
    transport: {
      sendJson: () => {},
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
  return llm;
}

describe("SessionRuntime tool_choice with rule G28", () => {
  it("sends auto on the first LLM request of a goodbye turn that names an order", async () => {
    const llm = await runOneTurn(GOODBYE, [
      { kind: "reply", text: "You are welcome. Goodbye!", latencyMs: 5 },
    ]);
    expect(llm.recordedCalls).toHaveLength(1);
    expect(llm.recordedCalls[0]!.toolChoice).toBe("auto");
  });

  it("sends required on the first LLM request of Where is order 1089?", async () => {
    const llm = await runOneTurn("Where is order 1089?", [
      {
        kind: "tool_call",
        preToolText: "",
        calls: [{ id: "call_1089", name: "get_order_status", argumentsJson: '{"order_id":"1089"}' }],
        latencyMs: 5,
      },
      { kind: "reply", text: "Order 1089 is on its way.", latencyMs: 5 },
    ]);
    expect(llm.recordedCalls).toHaveLength(2);
    expect(llm.recordedCalls[0]!.toolChoice).toBe("required");
    expect(llm.recordedCalls[1]!.toolChoice).toBe("auto");
  });
});
