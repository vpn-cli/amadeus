import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import type { SessionContext, SessionState } from "./types.js";

describe("session reducer — rows 14–27", () => {
  // Row 14: LLM_FIRST_TOKEN
  it("#14 LLM_FIRST_TOKEN THINKING cancels llm_first_token & llm_budget and starts streaming", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      timerGen: { llm_first_token: 2, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.llmFirstToken({ turnId: 1, reqGen: 1, at: 1500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "llm_first_token", gen: 2, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 1, turnId: 1 },
      { type: "stream_llm_tokens", turnId: 1, reqGen: 1 },
    ]);
  });

  it.each<SessionState>(["IDLE", "SPEAKING", "ENDED"])(
    "#14 LLM_FIRST_TOKEN ignored in %s",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: st === "SPEAKING" ? 1 : null,
        activeTurnKind: st === "SPEAKING" ? "reply" : null,
        reqGen: 1,
      });
      const res = reduceWithState(
        ctx,
        ev.llmFirstToken({ turnId: 1, reqGen: 1, at: 1500 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  // Row 15: AGENT_SENTENCE
  it.each<SessionState>(["THINKING", "SPEAKING"])(
    "#15 AGENT_SENTENCE %s appends sentence and emits send_agent_text",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: 1,
        activeTurnKind: "reply",
        reqGen: 1,
        sentences: [{ idx: 0, text: "First." }],
      });
      const res = reduceWithState(
        ctx,
        ev.agentSentence({ turnId: 1, reqGen: 1, idx: 1, text: "Second.", at: 1600 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state.sentences).toEqual([
        { idx: 0, text: "First." },
        { idx: 1, text: "Second." },
      ]);
      expect(res.effects).toEqual([
        { type: "send_agent_text", turnId: 1, idx: 1, text: "Second." },
      ]);
    },
  );

  it.each<SessionState>(["IDLE", "ENDED"])(
    "#15 AGENT_SENTENCE ignored in %s",
    (st) => {
      const ctx = makeContext({ state: st });
      const res = reduceWithState(
        ctx,
        ev.agentSentence({ turnId: 1, reqGen: 1, idx: 0, text: "Hi.", at: 1600 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  // Row 16: LLM_TOOL_CALL
  it("#16 LLM_TOOL_CALL THINKING (first call) runs parallel tools, emits ack without agent_audio_end, schedules tool + ack_end", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      ackSentForTurn: false,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const calls = [
      { callId: "c1", name: "get_order_status" },
      { callId: "c2", name: "get_order_status" },
    ] as const;
    const res = reduceWithState(
      ctx,
      ev.llmToolCall({ turnId: 1, reqGen: 1, calls, at: 1700 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      pendingToolCallIds: ["c1", "c2"],
      ackSentForTurn: true,
      ackPlaying: true,
      ackSource: "clip",
      timerGen: { ...ctx.timerGen, tool: 1, ack_end: 1 },
    });
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 1, turnId: 1 },
      { type: "run_tools", turnId: 1, reqGen: 1, calls },
      { type: "schedule_timeout", key: "tool", delayMs: 3000, gen: 1, turnId: 1 },
      { type: "send_tool_status", turnId: 1, name: "get_order_status", phase: "started" },
      { type: "send_tool_status", turnId: 1, name: "get_order_status", phase: "started" },
      { type: "send_audio_start", turnId: 1, kind: "ack" },
      { type: "send_clip", turnId: 1, clip: "ack" },
      {
        type: "schedule_timeout",
        key: "ack_end",
        delayMs:
          DEFAULT_SESSION_CONFIG.clips.ack.bytes / 48 +
          DEFAULT_SESSION_CONFIG.ackEndGraceMs,
        gen: 1,
        turnId: 1,
      },
    ]);
    expect(res.effects.some((e) => e.type === "send_agent_audio_end")).toBe(false);
  });

  it("#16 LLM_TOOL_CALL THINKING (ackSentForTurn=true) does not send second ack", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      ackSentForTurn: true,
      ackPlaying: false,
      timerGen: { llm_first_token: 2, llm_budget: 2 },
    });
    const calls = [{ callId: "c3", name: "get_order_status" }] as const;
    const res = reduceWithState(
      ctx,
      ev.llmToolCall({ turnId: 1, reqGen: 2, calls, at: 1800 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.effects.some((e) => e.type === "send_clip")).toBe(false);
    expect(res.effects.some((e) => e.type === "send_audio_start")).toBe(false);
  });

  it("#16 LLM_TOOL_CALL (repeat while pendingToolCallIds non-empty) THINKING ignores duplicate and logs debug duplicate_trigger", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      pendingToolCallIds: ["c1"],
      timerGen: { tool: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.llmToolCall({
        turnId: 1,
        reqGen: 1,
        calls: [{ callId: "c2", name: "get_order_status" }],
        at: 1800,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "duplicate_trigger",
        turnId: 1,
        details: { eventType: "LLM_TOOL_CALL", reqGen: 1 },
      },
    ]);
  });

  it.each<SessionState>(["IDLE", "ENDED"])(
    "#16 LLM_TOOL_CALL ignored in %s",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: null,
        activeTurnKind: null,
        reqGen: 1,
      });
      const res = reduceWithState(
        ctx,
        ev.llmToolCall({ turnId: 1, reqGen: 1, calls: [{ callId: "c1", name: "get_order_status" }], at: 1700 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  it("#16 LLM_TOOL_CALL (G16d, A3) THINKING with preToolText emits agent_text idx 0, speak_ack_text, provisional ack_end, and reply idx starts at 1", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const preToolText = "Let me check that for you.";
    const calls = [{ callId: "c1", name: "get_order_status" }] as const;
    const res = reduceWithState(
      ctx,
      ev.llmToolCall({ turnId: 1, reqGen: 1, calls, preToolText, at: 1700 }),
      DEFAULT_SESSION_CONFIG,
    );
    const expectedProvisionalMs =
      DEFAULT_SESSION_CONFIG.ttsFirstAudioMs +
      preToolText.length * DEFAULT_SESSION_CONFIG.msPerChar +
      DEFAULT_SESSION_CONFIG.ackEndGraceMs;

    expect(res.state.ackSentForTurn).toBe(true);
    expect(res.state.ackPlaying).toBe(true);
    expect(res.state.ackSource).toBe("model");
    expect(res.state.modelAckText).toBe(preToolText);
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 1, turnId: 1 },
      { type: "run_tools", turnId: 1, reqGen: 1, calls },
      { type: "schedule_timeout", key: "tool", delayMs: 3000, gen: 1, turnId: 1 },
      { type: "send_tool_status", turnId: 1, name: "get_order_status", phase: "started" },
      { type: "send_agent_text", turnId: 1, idx: 0, text: preToolText },
      { type: "send_audio_start", turnId: 1, kind: "ack" },
      { type: "speak_ack_text", turnId: 1, reqGen: 1, text: preToolText },
      { type: "schedule_timeout", key: "ack_end", delayMs: expectedProvisionalMs, gen: 1, turnId: 1 },
    ]);

    // Finish tool call and emit reply sentences -> idx starts at 1, never repeats 0
    const afterTool = reduceWithState(
      res.state,
      ev.toolResult({ turnId: 1, reqGen: 1, callId: "c1", name: "get_order_status", ok: true, at: 1800 }),
      DEFAULT_SESSION_CONFIG,
    );
    const afterS1 = reduceWithState(
      afterTool.state,
      ev.agentSentence({ turnId: 1, reqGen: 2, idx: 0, text: "Order 1042 has shipped.", at: 1900 }),
      DEFAULT_SESSION_CONFIG,
    );
    const afterS2 = reduceWithState(
      afterS1.state,
      ev.agentSentence({ turnId: 1, reqGen: 2, idx: 1, text: "It arrives tomorrow.", at: 1950 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(afterS1.effects).toEqual([
      { type: "send_agent_text", turnId: 1, idx: 1, text: "Order 1042 has shipped." },
    ]);
    expect(afterS2.effects).toEqual([
      { type: "send_agent_text", turnId: 1, idx: 2, text: "It arrives tomorrow." },
    ]);
  });

  it("#16 LLM_TOOL_CALL (A4) second tool call in turn with non-empty preToolText suppresses ack and logs ack_suppressed", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      ackSentForTurn: true,
      ackSource: "model",
      modelAckText: "Let me check that.",
      timerGen: { llm_first_token: 2, llm_budget: 2 },
    });
    const res = reduceWithState(
      ctx,
      ev.llmToolCall({
        turnId: 1,
        reqGen: 2,
        calls: [{ callId: "c2", name: "get_order_status" }],
        preToolText: "Checking the clock too.",
        at: 1900,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.modelAckText).toBe("Let me check that.");
    expect(res.effects.some((e) => e.type === "speak_ack_text")).toBe(false);
    expect(res.effects.some((e) => e.type === "send_clip")).toBe(false);
    expect(res.effects.some((e) => e.type === "send_agent_text")).toBe(false);
    expect(res.effects.at(-1)).toEqual({
      type: "log",
      level: "debug",
      event: "ack_suppressed",
      turnId: 1,
      details: { textLength: "Checking the clock too.".length },
    });
  });

  it("#16 LLM_TOOL_CALL (A1) THINKING after TTS_FIRST_FLUSH logs tool_call_after_reply_text, persists error, and starts no tool phase or ack", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      ttsFirstFlushAt: 1650,
      timerGen: { tts_first_audio: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.llmToolCall({
        turnId: 1,
        reqGen: 1,
        calls: [{ callId: "c1", name: "get_order_status" }],
        preToolText: "ignored",
        at: 1700,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "tool_call_after_reply_text",
        turnId: 1,
        details: { tools: ["get_order_status"] },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "tool_call_after_reply_text",
        message: "tool_call_after_reply_text",
        recoverable: true,
        at: 1700,
      },
    ]);
  });

  it("#16 LLM_TOOL_CALL (A14) SPEAKING matching active reply logs tool_call_after_reply_text and keeps state unchanged", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      timerGen: { tts_stall: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.llmToolCall({
        turnId: 1,
        reqGen: 1,
        calls: [{ callId: "c1", name: "get_order_status" }],
        at: 1750,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "tool_call_after_reply_text",
        turnId: 1,
        details: { tools: ["get_order_status"] },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "tool_call_after_reply_text",
        message: "tool_call_after_reply_text",
        recoverable: true,
        at: 1750,
      },
    ]);
  });

  it("#16 LLM_TOOL_CALL (A14) SPEAKING stale turnId or reqGen returns stale_event", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "reply",
      reqGen: 3,
      timerGen: { tts_stall: 1 },
    });
    const badTurn = reduceWithState(
      ctx,
      ev.llmToolCall({
        turnId: 1,
        reqGen: 3,
        calls: [{ callId: "c1", name: "get_order_status" }],
        at: 1750,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(badTurn.state).toBe(ctx);
    expect(badTurn.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "stale_event",
        details: { eventType: "LLM_TOOL_CALL", receivedTurnId: 1 },
      },
    ]);

    const badGen = reduceWithState(
      ctx,
      ev.llmToolCall({
        turnId: 2,
        reqGen: 2,
        calls: [{ callId: "c1", name: "get_order_status" }],
        at: 1750,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(badGen.state).toBe(ctx);
    expect(badGen.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "stale_event",
        details: { eventType: "LLM_TOOL_CALL", receivedTurnId: 2 },
      },
    ]);
  });

  it("#16 LLM_TOOL_CALL (A14) SPEAKING non-reply turn matching activeTurnId and reqGen is ignored", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "clip",
      reqGen: 1,
    });
    const res = reduceWithState(
      ctx,
      ev.llmToolCall({
        turnId: 2,
        reqGen: 1,
        calls: [{ callId: "c1", name: "get_order_status" }],
        at: 1760,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 17: TOOL_RESULT
  it("#17 TOOL_RESULT THINKING (first of two) updates pendingToolCallIds without starting follow-up LLM", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      pendingToolCallIds: ["c1", "c2"],
      timerGen: { tool: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.toolResult({ turnId: 1, reqGen: 1, callId: "c1", name: "get_order_status", ok: true, durationMs: 2, at: 1900 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.pendingToolCallIds).toEqual(["c2"]);
    expect(res.state.reqGen).toBe(1);
    expect(res.effects).toEqual([
      { type: "send_tool_status", turnId: 1, name: "get_order_status", phase: "succeeded" },
      { type: "enqueue_tool_call", turnId: 1, callId: "c1", name: "get_order_status", ok: true, durationMs: 2 },
    ]);
  });

  it("#17 TOOL_RESULT THINKING (last result, ok=false) starts follow-up LLM with fresh budget & reqGen", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      llmModelIndex: 1,
      toolUseRetried: true,
      pendingToolCallIds: ["c2"],
      timerGen: { tool: 1, llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.toolResult({ turnId: 1, reqGen: 1, callId: "c2", name: "get_order_status", ok: false, durationMs: 4, at: 1950 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      pendingToolCallIds: [],
      reqGen: 2,
      llmModelIndex: 0,
      llmFirstTokenLive: true,
      toolUseRetried: false,
      llmPhaseStartedAt: 1950,
      timerGen: { ...ctx.timerGen, llm_first_token: 2, llm_budget: 2 },
    });
    expect(res.effects).toEqual([
      { type: "send_tool_status", turnId: 1, name: "get_order_status", phase: "failed" },
      { type: "enqueue_tool_call", turnId: 1, callId: "c2", name: "get_order_status", ok: false, durationMs: 4 },
      {
        type: "persist_error",
        turnId: 1,
        stage: "tool",
        code: "tool_error",
        message: "get_order_status",
        recoverable: true,
        at: 1950,
      },
      { type: "cancel_timeout", key: "tool", gen: 1, turnId: 1 },
      { type: "start_llm", turnId: 1, reqGen: 2, modelIndex: 0 },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 1 },
      { type: "schedule_timeout", key: "llm_budget", delayMs: 3500, gen: 2, turnId: 1 },
    ]);
  });

  it("#17 TOOL_RESULT THINKING with unknown callId logs stale_event", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      pendingToolCallIds: ["c1"],
    });
    const res = reduceWithState(
      ctx,
      ev.toolResult({ turnId: 1, reqGen: 1, callId: "c99", at: 1950 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      { type: "log", level: "debug", event: "stale_event", details: { eventType: "TOOL_RESULT", receivedTurnId: 1 } },
    ]);
  });

  it.each<SessionState>(["IDLE", "SPEAKING", "ENDED"])(
    "#17 TOOL_RESULT ignored in %s",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: st === "SPEAKING" ? 1 : null,
        activeTurnKind: st === "SPEAKING" ? "reply" : null,
        reqGen: 1,
      });
      const res = reduceWithState(
        ctx,
        ev.toolResult({ turnId: 1, reqGen: 1, callId: "c1", at: 1900 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  // Row 18: TTS_FIRST_FLUSH
  it("#18 TTS_FIRST_FLUSH THINKING schedules tts_first_audio and records ttsFirstFlushAt", () => {
    const ctx = makeContext({ state: "THINKING", activeTurnId: 1, activeTurnKind: "reply", reqGen: 1 });
    const res = reduceWithState(
      ctx,
      ev.ttsFirstFlush({ turnId: 1, reqGen: 1, at: 2000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.timerGen.tts_first_audio).toBe(1);
    expect(res.state.ttsFirstFlushAt).toBe(2000);
    expect(res.effects).toEqual([
      { type: "schedule_timeout", key: "tts_first_audio", delayMs: 1500, gen: 1, turnId: 1 },
    ]);
  });

  it("#18 TTS_FIRST_FLUSH (repeat same request) THINKING ignores duplicate and logs debug duplicate_trigger (G12)", () => {
    const ctx = makeContext({ state: "THINKING", activeTurnId: 1, activeTurnKind: "reply", reqGen: 1 });
    const first = reduceWithState(
      ctx,
      ev.ttsFirstFlush({ turnId: 1, reqGen: 1, at: 2000 }),
      DEFAULT_SESSION_CONFIG,
    );
    const second = reduceWithState(
      first.state,
      ev.ttsFirstFlush({ turnId: 1, reqGen: 1, at: 2100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(second.state).toBe(first.state);
    expect(second.state.ttsFirstFlushAt).toBe(2000);
    expect(second.state.timerGen.tts_first_audio).toBe(1);
    expect(second.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "duplicate_trigger",
        turnId: 1,
        details: { eventType: "TTS_FIRST_FLUSH", reqGen: 1 },
      },
    ]);
  });

  it("#18 TTS_FIRST_FLUSH after reqGen change (TOOL_RESULT) cancels previous tts_first_audio and allows new flush (G12)", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      ttsFirstFlushAt: 1800,
      pendingToolCallIds: ["c1"],
      timerGen: { tool: 1, tts_first_audio: 1, llm_first_token: 1, llm_budget: 1 },
    });
    const afterTool = reduceWithState(
      ctx,
      ev.toolResult({ turnId: 1, reqGen: 1, callId: "c1", at: 1900 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(afterTool.state.reqGen).toBe(2);
    expect(afterTool.state.ttsFirstFlushAt).toBeNull();
    expect(afterTool.effects.some((e) => e.type === "cancel_timeout" && e.key === "tts_first_audio" && e.gen === 1)).toBe(true);

    const afterFlush = reduceWithState(
      afterTool.state,
      ev.ttsFirstFlush({ turnId: 1, reqGen: 2, at: 2200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(afterFlush.state.ttsFirstFlushAt).toBe(2200);
    expect(afterFlush.state.timerGen.tts_first_audio).toBe(2);
    expect(afterFlush.effects).toEqual([
      { type: "schedule_timeout", key: "tts_first_audio", delayMs: 1500, gen: 2, turnId: 1 },
    ]);
  });

  it.each<SessionState>(["IDLE", "SPEAKING", "ENDED"])(
    "#18 TTS_FIRST_FLUSH ignored in %s",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: st === "SPEAKING" ? 1 : null,
        activeTurnKind: st === "SPEAKING" ? "reply" : null,
        reqGen: 1,
      });
      const res = reduceWithState(
        ctx,
        ev.ttsFirstFlush({ turnId: 1, reqGen: 1, at: 2000 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  // Row 19: TTS_FLUSHED
  it.each<SessionState>(["THINKING", "SPEAKING"])(
    "#19 TTS_FLUSHED %s records sentence1AudioMs",
    (st) => {
      const ctx = makeContext({ state: st, activeTurnId: 1, activeTurnKind: "reply", reqGen: 1 });
      const res = reduceWithState(
        ctx,
        ev.ttsFlushed({ turnId: 1, reqGen: 1, audioMs: 1200, at: 2100 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toEqual({ ...ctx, sentence1AudioMs: 1200 });
      expect(res.effects).toEqual([]);
    },
  );

  it.each<SessionState>(["IDLE", "ENDED"])("#19 TTS_FLUSHED ignored in %s", (st) => {
    const ctx = makeContext({ state: st });
    const res = reduceWithState(
      ctx,
      ev.ttsFlushed({ turnId: 1, reqGen: 1, audioMs: 100, at: 2100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Rows 20-22: LLM_DONE
  it.each<SessionState>(["THINKING", "SPEAKING"])(
    "#20 LLM_DONE (speakableChars > 0) %s flushes chunker and accumulates speakableChars",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: 1,
        activeTurnKind: "reply",
        reqGen: 2,
        speakableChars: 10,
      });
      const res = reduceWithState(
        ctx,
        ev.llmDone({ turnId: 1, reqGen: 2, speakableChars: 25, at: 2200 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state.speakableChars).toBe(35);
      expect(res.effects).toEqual([{ type: "flush_chunker", turnId: 1, reqGen: 2 }]);
    },
  );

  it("#21 LLM_DONE (speakableChars=0, pendingToolCallIds non-empty) ignored in THINKING", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      pendingToolCallIds: ["c1"],
    });
    const res = reduceWithState(
      ctx,
      ev.llmDone({ turnId: 1, reqGen: 1, speakableChars: 0, hasToolCall: true, at: 2200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  it("#21-22 LLM_DONE (speakableChars=0) ignored in SPEAKING", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
    });
    const res = reduceWithState(
      ctx,
      ev.llmDone({ turnId: 1, reqGen: 1, speakableChars: 0, at: 2200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  it("#22 LLM_DONE (speakableChars=0, no pending tools) THINKING -> SPEAKING plays fallback clip", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      turnUserText: "hello",
      ackPlaying: true,
      timerGen: { llm_first_token: 1, llm_budget: 1, ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.llmDone({ turnId: 1, reqGen: 1, speakableChars: 0, at: 2200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.state.activeTurnKind).toBe("clip");
    expect(res.state.nextTurnId).toBe(3);
    expect(res.state.turnUserText).toBe("");
    expect(res.state.ackPlaying).toBe(false);
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 2, clearTts: false },
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 1, turnId: 1 },
      { type: "log", level: "warn", event: "llm_empty", turnId: 1 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "fallback", interrupted: false },
      { type: "store_clip_turn", turnId: 2, clip: "fallback", fallbackCause: "agent_error" },
      { type: "send_audio_start", turnId: 2, kind: "clip" },
      { type: "send_clip", turnId: 2, clip: "fallback", fallbackCause: "agent_error" },
      { type: "send_agent_audio_end", turnId: 2 },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  // Row 23: FIRST_AUDIO
  it("#23 FIRST_AUDIO THINKING -> SPEAKING clears ackPlaying, echoSuspect (G1), turnUserText and schedules tts_stall", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      turnUserText: "hello",
      ackSentForTurn: true,
      ackPlaying: true,
      echoSuspect: true,
      captureTurnId: 2,
      captureOrigin: "playback",
      timerGen: { tts_first_audio: 1, ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.firstAudio({ turnId: 1, reqGen: 2, at: 2300 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      state: "SPEAKING",
      ackPlaying: false,
      echoSuspect: false,
      turnUserText: "",
      timerGen: { ...ctx.timerGen, tts_stall: 1 },
    });
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "llm_first_token", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 1, turnId: 1 },
      { type: "send_audio_start", turnId: 1, kind: "reply" },
      { type: "schedule_timeout", key: "tts_stall", delayMs: 2000, gen: 1, turnId: 1 },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  it("#23 FIRST_AUDIO THINKING (llmFirstTokenLive=true) cancels request timers and logs out_of_order_event", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      llmFirstTokenLive: true,
      ttsFirstFlushAt: 2200,
      timerGen: {
        llm_first_token: 1,
        llm_budget: 1,
        tts_first_audio: 1,
        ack_end: 1,
      },
    });
    const res = reduceWithState(
      ctx,
      ev.firstAudio({ turnId: 1, reqGen: 2, at: 2300 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      state: "SPEAKING",
      ackPlaying: false,
      echoSuspect: false,
      llmFirstTokenLive: false,
      ttsFirstFlushAt: null,
      turnUserText: "",
      timerGen: { ...ctx.timerGen, tts_stall: 1 },
    });
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 1, turnId: 1 },
      {
        type: "log",
        level: "warn",
        event: "out_of_order_event",
        turnId: 1,
        details: {
          eventType: "FIRST_AUDIO",
          turnId: 1,
          reqGen: 2,
          activeTurnId: 1,
          activeReqGen: 2,
        },
      },
      { type: "send_audio_start", turnId: 1, kind: "reply" },
      { type: "schedule_timeout", key: "tts_stall", delayMs: 2000, gen: 1, turnId: 1 },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  it.each<SessionState>(["IDLE", "SPEAKING", "ENDED"])(
    "#23 FIRST_AUDIO ignored in %s",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: st === "SPEAKING" ? 1 : null,
        activeTurnKind: st === "SPEAKING" ? "reply" : null,
        reqGen: 1,
      });
      const res = reduceWithState(
        ctx,
        ev.firstAudio({ turnId: 1, reqGen: 1, at: 2300 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  // Row 24: TTS_AUDIO_CHUNK
  it("#24 TTS_AUDIO_CHUNK SPEAKING resets tts_stall", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      timerGen: { tts_stall: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.ttsAudioChunk({ turnId: 1, reqGen: 1, at: 2400 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.timerGen.tts_stall).toBe(2);
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "tts_stall", gen: 1, turnId: 1 },
      { type: "schedule_timeout", key: "tts_stall", delayMs: 2000, gen: 2, turnId: 1 },
    ]);
  });

  it.each<SessionState>(["IDLE", "THINKING", "ENDED"])(
    "#24 TTS_AUDIO_CHUNK ignored in %s",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: st === "THINKING" ? 1 : null,
        activeTurnKind: st === "THINKING" ? "reply" : null,
        reqGen: 1,
      });
      const res = reduceWithState(
        ctx,
        ev.ttsAudioChunk({ turnId: 1, reqGen: 1, at: 2400 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  it("#24 TTS_AUDIO_CHUNK SPEAKING logs out_of_order_event after TTS_DONE and ignores clip turns (L1)", () => {
    const afterDone = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      replyAudioMsTotal: 1000,
    });
    const res1 = reduceWithState(
      afterDone,
      ev.ttsAudioChunk({ turnId: 1, reqGen: 1, at: 2450 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res1.state).toBe(afterDone);
    expect(res1.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "out_of_order_event",
        turnId: 1,
        details: {
          eventType: "TTS_AUDIO_CHUNK",
          turnId: 1,
          reqGen: 1,
          activeTurnId: 1,
          activeReqGen: 1,
        },
      },
    ]);

    const clipCtx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "clip",
      reqGen: 1,
    });
    const res2 = reduceWithState(
      clipCtx,
      ev.ttsAudioChunk({ turnId: 2, reqGen: 1, at: 2450 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res2.state).toBe(clipCtx);
    expect(res2.effects).toEqual([]);
  });

  // Row 25: TTS_DONE
  it("#25 TTS_DONE SPEAKING cancels tts_stall, computes replyAudioMsTotal, emits agent_audio_end (no total_bytes)", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      timerGen: { tts_stall: 2 },
    });
    const res = reduceWithState(
      ctx,
      ev.ttsDone({ turnId: 1, reqGen: 1, totalBytes: 169_920, at: 2500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      replyAudioMsTotal: 3540,
    });
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "tts_stall", gen: 2, turnId: 1 },
      { type: "send_agent_audio_end", turnId: 1 },
    ]);
  });

  it.each<SessionState>(["IDLE", "THINKING", "ENDED"])(
    "#25 TTS_DONE ignored in %s",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: st === "THINKING" ? 1 : null,
        activeTurnKind: st === "THINKING" ? "reply" : null,
        reqGen: 1,
      });
      const res = reduceWithState(
        ctx,
        ev.ttsDone({ turnId: 1, reqGen: 1, totalBytes: 9600, at: 2500 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  // Row 26: PLAYBACK_DONE
  it("#26 PLAYBACK_DONE SPEAKING reply -> LISTENING commits turn, emits metrics, arms silence", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      sentences: [
        { idx: 0, text: "Hello." },
        { idx: 1, text: "How can I help?" },
      ],
      timerGen: { tts_stall: 2, silence: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.playbackDone({ turnId: 1, playedMs: 1400, wsRttMs: 20, at: 2600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      state: "LISTENING",
      activeTurnId: null,
      activeTurnKind: null,
      sentences: [],
      lastAgentAudio: { text: "Hello. How can I help?", endedAt: 2600 },
      timerGen: { ...ctx.timerGen, silence: 2 },
    });
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "tts_stall", gen: 2, turnId: 1 },
      {
        type: "commit_agent_turn",
        turnId: 1,
        text: "Hello. How can I help?",
        ackText: "",
        replyText: "Hello. How can I help?",
        playedMs: 1400,
        interrupted: false,
        heardEstimated: false,
      },
      { type: "flush_turn_metrics", turnId: 1, outcome: "ok", interrupted: false },
      { type: "send_turn_metrics", turnId: 1, outcome: "ok", interrupted: false },
      { type: "schedule_timeout", key: "silence", delayMs: 120_000, gen: 2 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("#26 PLAYBACK_DONE SPEAKING clip -> LISTENING emits no turn_metrics", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "clip",
      timerGen: { silence: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.playbackDone({ turnId: 2, playedMs: 2000, wsRttMs: 20, at: 2600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.effects).toEqual([
      { type: "schedule_timeout", key: "silence", delayMs: 120_000, gen: 2 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("#26 PLAYBACK_DONE SPEAKING (playback capture, speechInProgress=true) -> LISTENING sets echoSuspect and ref", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      sentences: [{ idx: 0, text: "Done." }],
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
      timerGen: { tts_stall: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.playbackDone({ turnId: 1, playedMs: 800, wsRttMs: 500, at: 3000 }), // capped at 300/2 = 150 -> 2850
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.echoSuspect).toBe(true);
    expect(res.state.captureTurnId).toBe(2);
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "tts_stall", gen: 1, turnId: 1 },
      {
        type: "commit_agent_turn",
        turnId: 1,
        text: "Done.",
        ackText: "",
        replyText: "Done.",
        playedMs: 800,
        interrupted: false,
        heardEstimated: false,
      },
      { type: "flush_turn_metrics", turnId: 1, outcome: "ok", interrupted: false },
      { type: "send_turn_metrics", turnId: 1, outcome: "ok", interrupted: false },
      { type: "set_echo_reference", turnId: 2, refAt: 2850 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("#26 PLAYBACK_DONE SPEAKING (playback capture, !speechInProgress, heldFinalText) discards capture and logs held_final_discarded", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "clip",
      captureTurnId: 3,
      captureOrigin: "playback",
      speechInProgress: false,
      heldFinalText: "ignored speech",
      timerGen: { silence: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.playbackDone({ turnId: 2, playedMs: 1000, wsRttMs: 20, at: 3100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.captureTurnId).toBeNull();
    expect(res.state.heldFinalText).toBe("");
    expect(res.effects).toEqual([
      { type: "log", level: "debug", event: "held_final_discarded", turnId: 3 },
      { type: "schedule_timeout", key: "silence", delayMs: 120_000, gen: 2 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("#26 PLAYBACK_DONE SPEAKING goodbye -> ENDED emits state(ENDED) -> call_ended -> close 1000", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 4,
      activeTurnKind: "clip",
      goodbyeTurnId: 4,
      goodbyeEndReason: "silence_timeout",
      timerGen: { goodbye_close: 1, max_call: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.playbackDone({ turnId: 4, playedMs: 1500, wsRttMs: 20, at: 5000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("ENDED");
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "goodbye_close", gen: 1 },
      { type: "cancel_timeout", key: "max_call", gen: 1 },
      { type: "persist_session_end", reason: "silence_timeout", at: 5000 },
      { type: "close_providers" },
      { type: "send_state", state: "ENDED" },
      { type: "send_call_ended", reason: "silence_timeout" },
      { type: "close_ws", code: 1000 },
    ]);
  });

  it.each<SessionContext>([
    makeContext({ state: "IDLE" }),
    makeContext({ state: "THINKING", activeTurnId: 1, activeTurnKind: "reply" }),
    makeContext({ state: "ENDED" }),
  ])("#26 PLAYBACK_DONE ignored in $state", (ctx) => {
    const res = reduceWithState(
      ctx,
      ev.playbackDone({ turnId: 1, at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 27: INTERRUPT
  it("#27 INTERRUPT THINKING (!ackSentForTurn) logs stale_event (C2)", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      ackSentForTurn: false,
    });
    const res = reduceWithState(
      ctx,
      ev.interrupt({ turnId: 1, playedMs: 0, at: 2000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      { type: "log", level: "debug", event: "stale_event", details: { eventType: "INTERRUPT", receivedTurnId: 1 } },
    ]);
  });

  it("#27 INTERRUPT THINKING (ackSentForTurn, speechInProgress) -> LISTENING aborts ack and continues capture", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      ackSentForTurn: true,
      ackPlaying: true,
      echoSuspect: true,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      bufferedPartials: ["hold on"],
      timerGen: { tool: 1, ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.interrupt({ turnId: 1, playedMs: 300, at: 2100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.echoSuspect).toBe(false);
    expect(res.state.bufferedPartials).toEqual([]);
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 2, clearTts: false },
      { type: "cancel_timeout", key: "llm_first_token", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 1, turnId: 1 },
      {
        type: "commit_agent_turn",
        turnId: 1,
        text: "",
        ackText: "",
        replyText: "",
        playedMs: 300,
        interrupted: true,
        heardEstimated: false,
      },
      { type: "flush_turn_metrics", turnId: 1, outcome: "interrupted", interrupted: true },
      { type: "send_turn_metrics", turnId: 1, outcome: "interrupted", interrupted: true },
      { type: "send_transcript_partial", turnId: 2, text: "hold on" },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("#27 INTERRUPT SPEAKING reply (heldFinalText) -> THINKING promotes heldFinalText with heard truncation and clearTts=true", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      ackSentForTurn: true,
      sentences: [
        { idx: 0, text: "Your order 1042 has shipped." },
        { idx: 1, text: "It arrives tomorrow." },
        { idx: 2, text: "Need anything else?" },
      ],
      sentence1AudioMs: 1200,
      replyAudioMsTotal: 3540,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: false,
      finalizeAt: 3900,
      heldFinalText: "cancel that",
      timerGen: { tts_stall: 1, llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.interrupt({
        turnId: 1,
        playedMs: 1750 + DEFAULT_SESSION_CONFIG.clips.ack.bytes / 48,
        at: 4000,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("THINKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.state.turnUserText).toBe("cancel that");
    expect(res.state.heldFinalText).toBe("");
    expect(res.state.captureTurnId).toBeNull();
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 3, clearTts: true },
      { type: "cancel_timeout", key: "tts_stall", gen: 1, turnId: 1 },
      {
        type: "commit_agent_turn",
        turnId: 1,
        text: "Your order 1042 has shipped. It...",
        ackText: "",
        replyText: "Your order 1042 has shipped. It...",
        playedMs: 1750 + DEFAULT_SESSION_CONFIG.clips.ack.bytes / 48,
        interrupted: true,
        heardEstimated: false,
      },
      { type: "flush_turn_metrics", turnId: 1, outcome: "interrupted", interrupted: true },
      { type: "send_turn_metrics", turnId: 1, outcome: "interrupted", interrupted: true },
      { type: "send_transcript_final", turnId: 2, text: "cancel that" },
      { type: "upsert_user_turn", turnId: 2, text: "cancel that" },
      { type: "create_turn_abort", turnId: 2, reqGen: 4 },
      { type: "start_llm", turnId: 2, reqGen: 4, modelIndex: 0 },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 2 },
      { type: "schedule_timeout", key: "llm_budget", delayMs: 3500, gen: 2, turnId: 2 },
      { type: "send_state", state: "THINKING" },
    ]);
  });

  it("#27 INTERRUPT SPEAKING reply (VAD_END done, no final yet) -> LISTENING schedules remaining stt_final", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      sentences: [{ idx: 0, text: "Hello world." }],
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: false,
      finalizeAt: 3600,
      timerGen: { tts_stall: 1, stt_final: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.interrupt({ turnId: 1, playedMs: 200, at: 4000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.effects.at(-2)).toEqual({
      type: "schedule_timeout",
      key: "stt_final",
      delayMs: 600,
      gen: 2,
      turnId: 2,
    });
    expect(res.effects.at(-1)).toEqual({ type: "send_state", state: "LISTENING" });
  });

  it("#27 INTERRUPT SPEAKING clip -> LISTENING sets clearTts=false and emits no turn_metrics (G3)", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "clip",
      reqGen: 2,
      timerGen: { silence: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.interrupt({ turnId: 2, playedMs: 400, at: 4100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 2, reqGen: 3, clearTts: false },
      { type: "schedule_timeout", key: "silence", delayMs: 120_000, gen: 2 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("#27 INTERRUPT SPEAKING reply (heldFinalText set, speechInProgress=true) -> LISTENING moves heldFinalText to captureFinalText without startTurn (A2)", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      sentences: [{ idx: 0, text: "Hello world." }],
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
      heldFinalText: "wait",
      captureFinalText: "actually",
      bufferedPartials: ["actually"],
      timerGen: { tts_stall: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.interrupt({ turnId: 1, playedMs: 300, at: 4000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.activeTurnId).toBeNull();
    expect(res.state.captureTurnId).toBe(2);
    expect(res.state.captureFinalText).toBe("wait actually");
    expect(res.state.heldFinalText).toBe("");
    expect(res.state.bufferedPartials).toEqual([]);
    expect(res.effects.some((e) => e.type === "start_llm")).toBe(false);
    expect(res.effects.some((e) => e.type === "send_transcript_partial" && e.text === "actually")).toBe(true);
    expect(res.effects.at(-1)).toEqual({ type: "send_state", state: "LISTENING" });

    // Next finalize final after VAD_END starts the turn with combined captureFinalText
    const afterVadEnd = reduceWithState(
      res.state,
      ev.vadEnd({ turnId: 2, at: 4100 }),
      DEFAULT_SESSION_CONFIG,
    );
    const afterFinal = reduceWithState(
      afterVadEnd.state,
      ev.sttFinal({ turnId: 2, text: "stop now", fromFinalize: true, at: 4200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(afterFinal.state.state).toBe("THINKING");
    expect(afterFinal.state.turnUserText).toBe("wait actually stop now");
    expect(afterFinal.state.captureFinalText).toBe("");
  });

  it("#27 INTERRUPT THINKING (ackSentForTurn, heldFinalText set, speechInProgress=true) -> LISTENING moves heldFinalText to captureFinalText without startTurn (A2)", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      ackSentForTurn: true,
      ackPlaying: true,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
      heldFinalText: "hold on",
      captureFinalText: "more",
      timerGen: { tool: 1, ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.interrupt({ turnId: 1, playedMs: 200, at: 2100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.activeTurnId).toBeNull();
    expect(res.state.captureTurnId).toBe(2);
    expect(res.state.captureFinalText).toBe("hold on more");
    expect(res.state.heldFinalText).toBe("");
    expect(res.effects.some((e) => e.type === "start_llm")).toBe(false);
    expect(res.effects.at(-1)).toEqual({ type: "send_state", state: "LISTENING" });
  });

  it.each<SessionContext>([
    makeContext({ state: "IDLE" }),
    makeContext({ state: "SPEAKING", activeTurnId: 3, activeTurnKind: "clip", goodbyeTurnId: 3 }),
    makeContext({ state: "ENDED" }),
  ])("#27 INTERRUPT ignored in $state (goodbye=$goodbyeTurnId)", (ctx) => {
    const res = reduceWithState(
      ctx,
      ev.interrupt({ turnId: ctx.activeTurnId ?? 1, playedMs: 100, at: 4100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  it("#16/#19/#24/#44 (A2) provisional ack_end fires with no ack audio, and ack chunk + ack TTS_FLUSHED schedules exact ack_end", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const preToolText = "Let me check that.";
    const afterToolCall = reduceWithState(
      ctx,
      ev.llmToolCall({
        turnId: 1,
        reqGen: 1,
        calls: [{ callId: "c1", name: "get_order_status" }],
        preToolText,
        at: 1000,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    const provisionalGen = afterToolCall.state.timerGen.ack_end;
    expect(provisionalGen).toBe(1);

    // Branch 1: No ack audio arrives -> provisional ack_end fires and clears ackPlaying
    const afterNoAudioAckEnd = reduceWithState(
      afterToolCall.state,
      ev.timeout({ key: "ack_end", turnId: 1, gen: provisionalGen, at: 3870 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(afterNoAudioAckEnd.state.ackPlaying).toBe(false);
    expect(afterNoAudioAckEnd.effects).toEqual([]);

    // Branch 2: Ack chunks arrive at 1120, 1140, then TTS_FLUSHED(ack, 1000 ms) arrives at 2120
    const afterChunk1 = reduceWithState(
      afterToolCall.state,
      ev.ttsAudioChunk({ turnId: 1, reqGen: 1, segment: "ack", at: 1120 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(afterChunk1.state.firstAckByteAt).toBe(1120);
    expect(afterChunk1.effects).toEqual([]);

    const afterChunk2 = reduceWithState(
      afterChunk1.state,
      ev.ttsAudioChunk({ turnId: 1, reqGen: 1, segment: "ack", at: 1140 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(afterChunk2.state.firstAckByteAt).toBe(1120);

    const afterAckFlushed = reduceWithState(
      afterChunk2.state,
      ev.ttsFlushed({ turnId: 1, reqGen: 1, segment: "ack", audioMs: 1000, at: 2120 }),
      DEFAULT_SESSION_CONFIG,
    );
    // Exact target = 1120 + 1000 + 200 = 2320 -> remaining delay = 2320 - 2120 = 200 ms
    expect(afterAckFlushed.state.ackAudioMs).toBe(1000);
    expect(afterAckFlushed.state.sentence1AudioMs).toBeNull();
    expect(afterAckFlushed.effects).toEqual([
      { type: "cancel_timeout", key: "ack_end", gen: 1, turnId: 1 },
      { type: "schedule_timeout", key: "ack_end", delayMs: 200, gen: 2, turnId: 1 },
    ]);

    // Branch 3: TTS_FLUSHED(ack) when firstAckByteAt is null schedules ackEndGraceMs
    const afterFlushedNoByte = reduceWithState(
      afterToolCall.state,
      ev.ttsFlushed({ turnId: 1, reqGen: 1, segment: "ack", audioMs: 800, at: 1500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(afterFlushedNoByte.effects).toEqual([
      { type: "cancel_timeout", key: "ack_end", gen: 1, turnId: 1 },
      {
        type: "schedule_timeout",
        key: "ack_end",
        delayMs: DEFAULT_SESSION_CONFIG.ackEndGraceMs,
        gen: 2,
        turnId: 1,
      },
    ]);
  });

  it("#19/#24 (A2) ack segment TTS_AUDIO_CHUNK and TTS_FLUSHED are ignored in SPEAKING", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      timerGen: { tts_stall: 1 },
    });
    const rChunk = reduceWithState(
      ctx,
      ev.ttsAudioChunk({ turnId: 1, reqGen: 1, segment: "ack", at: 2000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(rChunk.state).toBe(ctx);
    expect(rChunk.effects).toEqual([]);

    const rFlushed = reduceWithState(
      ctx,
      ev.ttsFlushed({ turnId: 1, reqGen: 1, segment: "ack", audioMs: 500, at: 2010 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(rFlushed.state).toBe(ctx);
    expect(rFlushed.effects).toEqual([]);
  });

  it("#16–#26 (A17) full model-ack turn effect order through PLAYBACK_DONE", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const orderedEffects: string[] = [];
    const record = (effects: readonly { readonly type: string; readonly [k: string]: unknown }[]) => {
      for (const e of effects) {
        if (e.type === "send_audio_start") {
          orderedEffects.push(`audio_start(${String(e.kind)})`);
        } else if (e.type === "speak_ack_text") {
          orderedEffects.push("speak_ack_text");
        } else if (e.type === "send_agent_audio_end") {
          orderedEffects.push("agent_audio_end");
        } else if (e.type === "commit_agent_turn") {
          orderedEffects.push("commit_agent_turn");
        }
      }
    };

    const s1 = reduceWithState(
      ctx,
      ev.llmToolCall({
        turnId: 1,
        reqGen: 1,
        calls: [{ callId: "c1", name: "get_order_status" }],
        preToolText: "Let me check that.",
        at: 1000,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    record(s1.effects);

    const s2 = reduceWithState(
      s1.state,
      ev.ttsAudioChunk({ turnId: 1, reqGen: 1, segment: "ack", at: 1120 }),
      DEFAULT_SESSION_CONFIG,
    );
    record(s2.effects);
    expect(s2.state.state).toBe("THINKING");

    const s3 = reduceWithState(
      s2.state,
      ev.ttsFlushed({ turnId: 1, reqGen: 1, segment: "ack", audioMs: 900, at: 1300 }),
      DEFAULT_SESSION_CONFIG,
    );
    record(s3.effects);
    expect(s3.state.ackAudioMs).toBe(900);

    const s4 = reduceWithState(
      s3.state,
      ev.toolResult({ turnId: 1, reqGen: 1, callId: "c1", name: "get_order_status", ok: true, at: 1350 }),
      DEFAULT_SESSION_CONFIG,
    );
    const s5 = reduceWithState(
      s4.state,
      ev.llmFirstToken({ turnId: 1, reqGen: 2, at: 1500 }),
      DEFAULT_SESSION_CONFIG,
    );
    const s6 = reduceWithState(
      s5.state,
      ev.agentSentence({ turnId: 1, reqGen: 2, idx: 0, text: "Your order 1042 has shipped.", at: 1550 }),
      DEFAULT_SESSION_CONFIG,
    );
    const s7 = reduceWithState(
      s6.state,
      ev.ttsFirstFlush({ turnId: 1, reqGen: 2, at: 1560 }),
      DEFAULT_SESSION_CONFIG,
    );
    const s8 = reduceWithState(
      s7.state,
      ev.firstAudio({ turnId: 1, reqGen: 2, at: 1670 }),
      DEFAULT_SESSION_CONFIG,
    );
    record(s8.effects);
    expect(s8.state.state).toBe("SPEAKING");

    const s9 = reduceWithState(
      s8.state,
      ev.ttsAudioChunk({ turnId: 1, reqGen: 2, segment: "reply", at: 1700 }),
      DEFAULT_SESSION_CONFIG,
    );
    const s10 = reduceWithState(
      s9.state,
      ev.ttsDone({ turnId: 1, reqGen: 2, totalBytes: 48_000, at: 1800 }),
      DEFAULT_SESSION_CONFIG,
    );
    record(s10.effects);
    expect(s10.state.replyAudioMsTotal).toBe(1000);

    const s11 = reduceWithState(
      s10.state,
      ev.playbackDone({ turnId: 1, playedMs: 1900, wsRttMs: 20, at: 2900 }),
      DEFAULT_SESSION_CONFIG,
    );
    record(s11.effects);

    expect(orderedEffects).toEqual([
      "audio_start(ack)",
      "speak_ack_text",
      "audio_start(reply)",
      "agent_audio_end",
      "commit_agent_turn",
    ]);
    expect(s11.effects).toContainEqual({
      type: "commit_agent_turn",
      turnId: 1,
      text: "Let me check that. Your order 1042 has shipped.",
      ackText: "Let me check that.",
      replyText: "Your order 1042 has shipped.",
      playedMs: 1900,
      interrupted: false,
      heardEstimated: false,
    });
  });

  it("#27 INTERRUPT THINKING and SPEAKING with model ack compute ackText, replyText, and text via heard.ts (A3, A10)", () => {
    const thinkingCtx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      ackSentForTurn: true,
      ackPlaying: true,
      ackSource: "model",
      modelAckText: "Let me check that for you.",
      ackAudioMs: 1300,
      timerGen: { tool: 1, ack_end: 2 },
    });
    const rThinking = reduceWithState(
      thinkingCtx,
      ev.interrupt({ turnId: 1, playedMs: 650, at: 2000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(rThinking.effects).toContainEqual({
      type: "commit_agent_turn",
      turnId: 1,
      text: "Let me check...",
      ackText: "Let me check...",
      replyText: "",
      playedMs: 650,
      interrupted: true,
      heardEstimated: false,
    });

    const speakingCtx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      ackSentForTurn: true,
      ackSource: "model",
      modelAckText: "Let me check that for you.",
      ackAudioMs: 1000,
      sentences: [
        { idx: 1, text: "Your order 1042 has shipped." },
        { idx: 2, text: "It arrives tomorrow." },
      ],
      sentence1AudioMs: 1200,
      replyAudioMsTotal: 2400,
      timerGen: { tts_stall: 1 },
    });
    const rSpeaking = reduceWithState(
      speakingCtx,
      ev.interrupt({ turnId: 1, playedMs: 2750, at: 3500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(rSpeaking.effects).toContainEqual({
      type: "commit_agent_turn",
      turnId: 1,
      text: "Let me check that for you. Your order 1042 has shipped. It...",
      ackText: "Let me check that for you.",
      replyText: "Your order 1042 has shipped. It...",
      playedMs: 2750,
      interrupted: true,
      heardEstimated: false,
    });
  });
});
