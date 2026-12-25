import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { createInitialContext, DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import type { SessionContext, SessionState, TimeoutKey } from "./types.js";

describe("session reducer — rows 28–44 and N8", () => {
  // Row 28: TIMEOUT(stt_final)
  it("#28 TIMEOUT(stt_final) LISTENING with captureFinalText logs stt_timeout and starts turn without lastInterimText (R1d)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      finalizeAt: 2000,
      turnUserText: "check",
      captureFinalText: "order 1042",
      lastInterimText: "ignored interim",
      sttTurnOpen: true,
      reqGen: 2,
      timerGen: { stt_final: 1, llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "stt_final", turnId: 2, gen: 1, at: 3000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("THINKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.state.turnUserText).toBe("check order 1042");
    expect(res.state.captureFinalText).toBe("");
    expect(res.effects).toEqual([
      { type: "log", level: "warn", event: "stt_timeout", turnId: 2 },
      {
        type: "persist_error",
        turnId: 2,
        stage: "stt",
        code: "stt_timeout",
        message: "stt_final",
        recoverable: true,
        at: 3000,
      },
      { type: "send_transcript_final", turnId: 2, text: "check order 1042" },
      { type: "upsert_user_turn", turnId: 2, text: "check order 1042" },
      { type: "create_turn_abort", turnId: 2, reqGen: 3 },
      { type: "start_llm", turnId: 2, reqGen: 3, modelIndex: 0 },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 2 },
      { type: "schedule_timeout", key: "llm_budget", delayMs: 3500, gen: 2, turnId: 2 },
      { type: "send_state", state: "THINKING" },
    ]);
  });

  it("#28 STT_FINAL (late fromFinalize=true) after TIMEOUT(stt_final) started turn is stale with 1 debug log and no second turn (A6)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      finalizeAt: 2000,
      captureFinalText: "order 1042",
      sttTurnOpen: true,
      reqGen: 2,
      timerGen: { stt_final: 1, llm_first_token: 1, llm_budget: 1 },
    });
    const timedOut = reduceWithState(
      ctx,
      ev.timeout({ key: "stt_final", turnId: 2, gen: 1, at: 3000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(timedOut.state.state).toBe("THINKING");
    expect(timedOut.state.captureTurnId).toBeNull();

    const late = reduceWithState(
      timedOut.state,
      ev.sttFinal({ turnId: 2, text: "order 1042 please", fromFinalize: true, at: 3200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(late.state).toBe(timedOut.state);
    expect(late.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "stale_event",
        details: { eventType: "STT_FINAL", receivedTurnId: 2 },
      },
    ]);
  });

  it("#28 TIMEOUT(stt_final) LISTENING promotes combined lastInterimText -> THINKING", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      finalizeAt: 2000,
      turnUserText: "check",
      lastInterimText: "order 1042",
      sttTurnOpen: true,
      reqGen: 2,
      timerGen: { stt_final: 1, llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "stt_final", turnId: 2, gen: 1, at: 3000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("THINKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.state.turnUserText).toBe("check order 1042");
    expect(res.effects).toEqual([
      { type: "send_transcript_final", turnId: 2, text: "check order 1042" },
      { type: "upsert_user_turn", turnId: 2, text: "check order 1042" },
      { type: "create_turn_abort", turnId: 2, reqGen: 3 },
      { type: "start_llm", turnId: 2, reqGen: 3, modelIndex: 0 },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 2 },
      { type: "schedule_timeout", key: "llm_budget", delayMs: 3500, gen: 2, turnId: 2 },
      { type: "send_state", state: "THINKING" },
    ]);
  });

  it("#28 TIMEOUT(stt_final) LISTENING promotes carried turnUserText when lastInterimText is empty", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      finalizeAt: 2000,
      turnUserText: "carried text",
      lastInterimText: "",
      timerGen: { stt_final: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "stt_final", turnId: 2, gen: 1, at: 3000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("THINKING");
    expect(res.state.turnUserText).toBe("carried text");
    expect(res.effects[0]).toEqual({
      type: "send_transcript_final",
      turnId: 2,
      text: "carried text",
    });
  });

  it("#28 TIMEOUT(stt_final) LISTENING with no interim/carried text -> SPEAKING fallback clip", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      nextTurnId: 2,
      finalizeAt: 2000,
      timerGen: { stt_final: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "stt_final", turnId: 1, gen: 1, at: 3000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.state.activeTurnKind).toBe("clip");
    expect(res.state.captureTurnId).toBeNull();
    expect(res.effects).toEqual([
      {
        type: "persist_error",
        turnId: 1,
        stage: "stt",
        code: "stt_timeout",
        message: "stt_final",
        recoverable: true,
        at: 3000,
      },
      { type: "log", level: "warn", event: "stt_timeout", turnId: 1 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "fallback", interrupted: false },
      { type: "store_clip_turn", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_audio_start", turnId: 2, kind: "clip" },
      { type: "send_clip", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_agent_audio_end", turnId: 2 },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  // Row 29: TIMEOUT(llm_first_token)
  it("#29 TIMEOUT(llm_first_token) THINKING fails over to next model while chain remains", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      llmModelIndex: 0,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "llm_first_token", turnId: 1, gen: 1, at: 4000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("THINKING");
    expect(res.state.llmModelIndex).toBe(1);
    expect(res.state.reqGen).toBe(2);
    expect(res.effects).toEqual([
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "llm_timeout",
        message: `[failover model=${DEFAULT_SESSION_CONFIG.llmModels[0]!.model}] llm_first_token`,
        recoverable: true,
        at: 4000,
      },
      { type: "start_llm", turnId: 1, reqGen: 2, modelIndex: 1 },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 1 },
    ]);
  });

  it("#29 TIMEOUT(llm_first_token) THINKING exhausted chain -> SPEAKING fallback clip", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 3,
      llmModelIndex: DEFAULT_SESSION_CONFIG.llmModels.length - 1,
      turnUserText: "hello",
      ackPlaying: true,
      timerGen: { llm_first_token: 3, llm_budget: 1, ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "llm_first_token", turnId: 1, gen: 3, at: 5000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.state.turnUserText).toBe("");
    expect(res.state.ackPlaying).toBe(false);
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 4, clearTts: false },
      { type: "cancel_timeout", key: "llm_first_token", gen: 3, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 1, turnId: 1 },
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "llm_timeout",
        message: `[fallback model=${DEFAULT_SESSION_CONFIG.llmModels.at(-1)!.model}] llm_first_token`,
        recoverable: true,
        at: 5000,
      },
      { type: "log", level: "warn", event: "llm_timeout", turnId: 1 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "fallback", interrupted: false },
      { type: "store_clip_turn", turnId: 2, clip: "fallback", fallbackCause: "agent_error" },
      { type: "send_audio_start", turnId: 2, kind: "clip" },
      { type: "send_clip", turnId: 2, clip: "fallback", fallbackCause: "agent_error" },
      { type: "send_agent_audio_end", turnId: 2 },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  // Row 30: TIMEOUT(llm_budget)
  it("#30 TIMEOUT(llm_budget) THINKING -> SPEAKING fallback clip", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 2,
      timerGen: { llm_first_token: 2, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "llm_budget", turnId: 1, gen: 1, at: 5500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.effects.some((e) => e.type === "send_clip" && e.clip === "fallback")).toBe(true);
    expect(res.effects.some((e) =>
      e.type === "persist_error" &&
      e.stage === "llm" &&
      e.code === "llm_timeout" &&
      e.message === `[fallback model=${DEFAULT_SESSION_CONFIG.llmModels[0]!.model}] llm_budget` &&
      e.recoverable === true &&
      e.turnId === 1 &&
      e.at === 5500
    )).toBe(true);
    expect(res.effects.at(-1)).toEqual({ type: "send_state", state: "SPEAKING" });
  });

  // Row 31: TIMEOUT(tool)
  it("#31 TIMEOUT(tool) THINKING fails pending tools and starts follow-up LLM with fresh budget", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      llmModelIndex: 1,
      toolUseRetried: true,
      pendingToolCallIds: ["c1", "c2"],
      timerGen: { tool: 1, llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "tool", turnId: 1, gen: 1, at: 6000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      pendingToolCallIds: [],
      reqGen: 2,
      llmModelIndex: 0,
      llmFirstTokenLive: true,
      toolUseRetried: false,
      llmPhaseStartedAt: 6000,
      timerGen: { ...ctx.timerGen, llm_first_token: 2, llm_budget: 2 },
    });
    expect(res.effects).toEqual([
      {
        type: "fail_pending_tools",
        turnId: 1,
        callIds: ["c1", "c2"],
        error: "tool_timeout",
      },
      {
        type: "log",
        level: "warn",
        event: "tool_timeout",
        turnId: 1,
        details: { callIds: ["c1", "c2"] },
      },
      { type: "start_llm", turnId: 1, reqGen: 2, modelIndex: 0 },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 1 },
      { type: "schedule_timeout", key: "llm_budget", delayMs: 3500, gen: 2, turnId: 1 },
    ]);
  });

  // Row 32: TIMEOUT(tts_first_audio)
  it("#32 TIMEOUT(tts_first_audio) THINKING -> SPEAKING fallback clip", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      timerGen: { tts_first_audio: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "tts_first_audio", turnId: 1, gen: 1, at: 6500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.effects.find((e) => e.type === "log")).toEqual({
      type: "log",
      level: "warn",
      event: "tts_timeout",
      turnId: 1,
    });
    expect(res.effects.find((e) => e.type === "persist_error")).toEqual({
      type: "persist_error",
      turnId: 1,
      stage: "tts",
      code: "tts_timeout",
      message: "tts_first_audio",
      recoverable: true,
      at: 6500,
    });
  });

  // Row 33: TIMEOUT(tts_stall)
  it("#33 TIMEOUT(tts_stall) SPEAKING aborts stalled reply and plays fallback clip", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      replyAudioMsTotal: 1000,
      timerGen: { tts_stall: 2 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "tts_stall", turnId: 1, gen: 2, at: 7000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.state.activeTurnKind).toBe("clip");
    expect(res.state.replyAudioMsTotal).toBeNull();
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 2, clearTts: true },
      {
        type: "persist_error",
        turnId: 1,
        stage: "tts",
        code: "tts_stall",
        message: "tts_stall",
        recoverable: true,
        at: 7000,
      },
      { type: "log", level: "warn", event: "tts_stall", turnId: 1 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "fallback", interrupted: false },
      { type: "store_clip_turn", turnId: 2, clip: "fallback", fallbackCause: "agent_error" },
      { type: "send_audio_start", turnId: 2, kind: "clip" },
      { type: "send_clip", turnId: 2, clip: "fallback", fallbackCause: "agent_error" },
      { type: "send_agent_audio_end", turnId: 2 },
    ]);
  });

  // Row 34: TIMEOUT(goodbye_close)
  it("#34 TIMEOUT(goodbye_close) SPEAKING -> ENDED persists end, closes providers, emits state -> call_ended -> close 1000", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 3,
      activeTurnKind: "clip",
      goodbyeTurnId: 3,
      goodbyeEndReason: "max_duration",
      timerGen: { goodbye_close: 1, max_call: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "goodbye_close", gen: 1, at: 8000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("ENDED");
    expect(res.effects).toEqual([
      { type: "persist_session_end", reason: "max_duration", at: 8000 },
      { type: "close_providers" },
      { type: "send_state", state: "ENDED" },
      { type: "send_call_ended", reason: "max_duration" },
      { type: "close_ws", code: 1000 },
    ]);
  });

  // Row 35: TIMEOUT(silence)
  it("#35 TIMEOUT(silence) LISTENING -> SPEAKING plays goodbye clip and schedules goodbye_close", () => {
    const ctx = makeContext({
      state: "LISTENING",
      nextTurnId: 1,
      timerGen: { silence: 1, max_call: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "silence", gen: 1, at: 120_000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(1);
    expect(res.state.goodbyeTurnId).toBe(1);
    expect(res.state.goodbyeEndReason).toBe("silence_timeout");
    expect(res.effects).toEqual([
      { type: "store_clip_turn", turnId: 1, clip: "goodbye" },
      { type: "send_audio_start", turnId: 1, kind: "clip" },
      { type: "send_clip", turnId: 1, clip: "goodbye" },
      { type: "send_agent_audio_end", turnId: 1 },
      {
        type: "schedule_timeout",
        key: "goodbye_close",
        delayMs:
          DEFAULT_SESSION_CONFIG.clips.goodbye.bytes / 48 +
          DEFAULT_SESSION_CONFIG.goodbyeCloseGraceMs,
        gen: 1,
      },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  // Row 36: TIMEOUT(max_call)
  it("#36 TIMEOUT(max_call) LISTENING (carried turnUserText) flushes aborted (G6) and plays goodbye", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      nextTurnId: 3,
      turnUserText: "carried text",
      speechInProgress: true,
      timerGen: { max_call: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "max_call", gen: 1, at: 600_000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.goodbyeTurnId).toBe(3);
    expect(res.state.goodbyeEndReason).toBe("max_duration");
    expect(res.state.turnUserText).toBe("");
    expect(res.effects).toEqual([
      { type: "flush_turn_metrics", turnId: 2, outcome: "aborted", interrupted: false },
      { type: "store_clip_turn", turnId: 3, clip: "goodbye" },
      { type: "send_audio_start", turnId: 3, kind: "clip" },
      { type: "send_clip", turnId: 3, clip: "goodbye" },
      { type: "send_agent_audio_end", turnId: 3 },
      {
        type: "schedule_timeout",
        key: "goodbye_close",
        delayMs:
          DEFAULT_SESSION_CONFIG.clips.goodbye.bytes / 48 +
          DEFAULT_SESSION_CONFIG.goodbyeCloseGraceMs,
        gen: 1,
      },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  it("#36 TIMEOUT(max_call) THINKING aborts turn, flushes aborted, plays goodbye", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      timerGen: { llm_first_token: 1, llm_budget: 1, max_call: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "max_call", gen: 1, at: 600_000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.goodbyeTurnId).toBe(2);
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 2, clearTts: false },
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 0, turnId: 1 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "aborted", interrupted: false },
      { type: "store_clip_turn", turnId: 2, clip: "goodbye" },
      { type: "send_audio_start", turnId: 2, kind: "clip" },
      { type: "send_clip", turnId: 2, clip: "goodbye" },
      { type: "send_agent_audio_end", turnId: 2 },
      {
        type: "schedule_timeout",
        key: "goodbye_close",
        delayMs:
          DEFAULT_SESSION_CONFIG.clips.goodbye.bytes / 48 +
          DEFAULT_SESSION_CONFIG.goodbyeCloseGraceMs,
        gen: 1,
      },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  it("#36 TIMEOUT(max_call) SPEAKING reply aborts with clearTts=true, flushes aborted, plays goodbye", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      timerGen: { tts_stall: 1, max_call: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "max_call", gen: 1, at: 600_000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.goodbyeTurnId).toBe(2);
    expect(res.effects[0]).toEqual({ type: "abort_turn", turnId: 1, reqGen: 2, clearTts: true });
    expect(res.effects[1]).toEqual({ type: "cancel_timeout", key: "tts_stall", gen: 1, turnId: 1 });
    expect(res.effects[2]).toEqual({ type: "flush_turn_metrics", turnId: 1, outcome: "aborted", interrupted: false });
  });

  it("#36 TIMEOUT(max_call) SPEAKING (goodbyeTurnId!=null) logs goodbye_ignored", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "clip",
      goodbyeTurnId: 2,
      goodbyeEndReason: "silence_timeout",
      timerGen: { max_call: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "max_call", gen: 1, at: 600_000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "goodbye_ignored",
        details: { eventType: "TIMEOUT", key: "max_call" },
      },
    ]);
  });

  // Row 37: STAGE_ERROR (recoverable: true)
  it("#37 STAGE_ERROR (recoverable) IDLE logs only", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = reduceWithState(
      ctx,
      ev.stageError({ stage: "stt", code: "stt_error", recoverable: true, at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      { type: "log", level: "warn", event: "stage_error", details: { stage: "stt", code: "stt_error" } },
    ]);
  });

  it("#37 STAGE_ERROR (recoverable, stt closed) LISTENING idle logs late_stage_error and persists error without state change (G10)", () => {
    const ctx = makeContext({ state: "LISTENING" });
    const res = reduceWithState(
      ctx,
      ev.stageError({ stage: "stt", code: "stt_drop", recoverable: true, at: 200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "late_stage_error",
        details: { stage: "stt", code: "stt_drop", turnId: null, reqGen: 0 },
      },
      {
        type: "persist_error",
        turnId: null,
        stage: "stt",
        code: "stt_drop",
        message: "stt_drop",
        recoverable: true,
        at: 200,
      },
    ]);
  });

  it("#37 STAGE_ERROR (recoverable, stage=vad) LISTENING idle logs, sends, and persists error without fallback clip", () => {
    const ctx = makeContext({ state: "LISTENING" });
    const res = reduceWithState(
      ctx,
      ev.stageError({ stage: "vad", code: "vad_inference_error", recoverable: true, at: 210 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "stage_error",
        details: { stage: "vad", code: "vad_inference_error" },
      },
      {
        type: "send_error",
        code: "vad_inference_error",
        stage: "vad",
        message: "vad_inference_error",
        recoverable: true,
      },
      {
        type: "persist_error",
        turnId: null,
        stage: "vad",
        code: "vad_inference_error",
        message: "vad_inference_error",
        recoverable: true,
        at: 210,
      },
    ]);
  });

  it("#37 STAGE_ERROR (recoverable) LISTENING mid-speech defers fallback clip and flush until VAD_END (G11/A6)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      nextTurnId: 2,
      speechInProgress: true,
      sttTurnOpen: true,
    });
    const res1 = reduceWithState(
      ctx,
      ev.stageError({ stage: "stt", code: "stt_error", recoverable: true, turnId: 1, at: 300 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res1.state.state).toBe("LISTENING");
    expect(res1.state.fallbackPending).toBe(true);
    expect(res1.state.fallbackDeferredSource).toBe("stage_error");
    expect(res1.effects).toEqual([
      { type: "log", level: "warn", event: "stage_error", turnId: 1, details: { stage: "stt", code: "stt_error" } },
      { type: "send_error", code: "stt_error", stage: "stt", message: "stt_error", recoverable: true },
      { type: "persist_error", turnId: 1, stage: "stt", code: "stt_error", message: "stt_error", recoverable: true, at: 300 },
    ]);

    const res2 = reduceWithState(
      res1.state,
      ev.vadEnd({ turnId: 1, t0Seq: 10, vadEndMs: 400, at: 500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res2.state.state).toBe("SPEAKING");
    expect(res2.state.activeTurnId).toBe(2);
    expect(res2.state.fallbackPending).toBe(false);
    expect(res2.state.fallbackDeferredSource).toBeNull();
    expect(res2.effects).toEqual([
      { type: "record_vad_end", turnId: 1, t0Seq: 10, vadEndMs: 400 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "failed", interrupted: false },
      { type: "store_clip_turn", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_audio_start", turnId: 2, kind: "clip" },
      { type: "send_clip", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_agent_audio_end", turnId: 2 },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  it("#37 STAGE_ERROR (recoverable) LISTENING with speechInProgress=true and sttTurnOpen=false defers fallback until VAD_END", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      nextTurnId: 2,
      speechInProgress: true,
      sttTurnOpen: false,
    });
    const res1 = reduceWithState(
      ctx,
      ev.stageError({ stage: "stt", code: "stt_error", recoverable: true, turnId: 1, at: 300 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res1.state.state).toBe("LISTENING");
    expect(res1.state.fallbackPending).toBe(true);
    expect(res1.state.fallbackDeferredSource).toBe("stage_error");
    expect(res1.effects).toEqual([
      { type: "log", level: "warn", event: "stage_error", turnId: 1, details: { stage: "stt", code: "stt_error" } },
      { type: "send_error", code: "stt_error", stage: "stt", message: "stt_error", recoverable: true },
      { type: "persist_error", turnId: 1, stage: "stt", code: "stt_error", message: "stt_error", recoverable: true, at: 300 },
    ]);

    const res2 = reduceWithState(
      res1.state,
      ev.vadEnd({ turnId: 1, t0Seq: 12, vadEndMs: 300, at: 500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res2.state.state).toBe("SPEAKING");
    expect(res2.state.activeTurnId).toBe(2);
    expect(res2.state.activeTurnKind).toBe("clip");
    expect(res2.effects).toEqual([
      { type: "record_vad_end", turnId: 1, t0Seq: 12, vadEndMs: 300 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "failed", interrupted: false },
      { type: "store_clip_turn", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_audio_start", turnId: 2, kind: "clip" },
      { type: "send_clip", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_agent_audio_end", turnId: 2 },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  it("#37 STAGE_ERROR (recoverable) LISTENING with speechInProgress=false and sttTurnOpen=true flushes failed with nullT0Seq and plays fallback immediately", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      nextTurnId: 2,
      speechInProgress: false,
      sttTurnOpen: true,
    });
    const res = reduceWithState(
      ctx,
      ev.stageError({ stage: "stt", code: "stt_error", recoverable: true, turnId: 1, at: 300 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.effects).toEqual([
      { type: "log", level: "warn", event: "stage_error", turnId: 1, details: { stage: "stt", code: "stt_error" } },
      { type: "send_error", code: "stt_error", stage: "stt", message: "stt_error", recoverable: true },
      { type: "persist_error", turnId: 1, stage: "stt", code: "stt_error", message: "stt_error", recoverable: true, at: 300 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "failed", interrupted: false, nullT0Seq: true },
      { type: "store_clip_turn", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_audio_start", turnId: 2, kind: "clip" },
      { type: "send_clip", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_agent_audio_end", turnId: 2 },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  it("#37 STAGE_ERROR (recoverable) LISTENING while fallbackPending=true logs/persists error without overwriting fallbackDeferredSource (A5)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      speechInProgress: true,
      fallbackPending: true,
      fallbackDeferredSource: "stt_drop",
    });
    const res = reduceWithState(
      ctx,
      ev.stageError({ stage: "stt", code: "stt_ws_error", recoverable: true, turnId: 1, at: 350 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.fallbackPending).toBe(true);
    expect(res.state.fallbackDeferredSource).toBe("stt_drop");
    expect(res.effects).toEqual([
      { type: "log", level: "warn", event: "stage_error", turnId: 1, details: { stage: "stt", code: "stt_ws_error" } },
      { type: "send_error", code: "stt_ws_error", stage: "stt", message: "stt_ws_error", recoverable: true },
      { type: "persist_error", turnId: 1, stage: "stt", code: "stt_ws_error", message: "stt_ws_error", recoverable: true, at: 350 },
    ]);
  });

  it("#37/#42/#43 goodbye, ENDED, and WS_CLOSE clear fallbackPending with no fallback clip (A5)", () => {
    const pending = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      nextTurnId: 2,
      speechInProgress: true,
      fallbackPending: true,
      fallbackDeferredSource: "stage_error",
      timerGen: { max_call: 1 },
    });

    const maxCallRes = reduceWithState(
      pending,
      ev.timeout({ key: "max_call", gen: 1, at: 5000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(maxCallRes.state.state).toBe("SPEAKING");
    expect(maxCallRes.state.fallbackPending).toBe(false);
    expect(maxCallRes.state.fallbackDeferredSource).toBeNull();
    expect(maxCallRes.effects.some((e) => e.type === "send_clip" && e.clip === "goodbye")).toBe(true);
    expect(maxCallRes.effects.some((e) => e.type === "send_clip" && e.clip === "fallback")).toBe(false);

    const endCallRes = reduceWithState(pending, ev.endCall(5000), DEFAULT_SESSION_CONFIG);
    expect(endCallRes.state.state).toBe("ENDED");
    expect(endCallRes.state.fallbackPending).toBe(false);
    expect(endCallRes.state.fallbackDeferredSource).toBeNull();
    expect(endCallRes.effects.some((e) => e.type === "send_clip" && e.clip === "fallback")).toBe(false);

    const fatalRes = reduceWithState(
      pending,
      ev.stageError({ stage: "stt", code: "stt_auth_error", recoverable: false, turnId: 1, at: 5000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(fatalRes.state.state).toBe("ENDED");
    expect(fatalRes.state.fallbackPending).toBe(false);
    expect(fatalRes.state.fallbackDeferredSource).toBeNull();

    const wsCloseRes = reduceWithState(pending, ev.wsClose(5000), DEFAULT_SESSION_CONFIG);
    expect(wsCloseRes.state.state).toBe("ENDED");
    expect(wsCloseRes.state.fallbackPending).toBe(false);
    expect(wsCloseRes.state.fallbackDeferredSource).toBeNull();
  });

  it("#37 STAGE_ERROR (recoverable, preFirstToken) THINKING fails over to next model within llm_budget", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      llmModelIndex: 0,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.stageError({
        stage: "llm",
        code: "llm_rate_limit",
        recoverable: true,
        turnId: 1,
        reqGen: 1,
        preFirstToken: true,
        at: 400,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("THINKING");
    expect(res.state.llmModelIndex).toBe(1);
    expect(res.state.reqGen).toBe(2);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "stage_error",
        turnId: 1,
        details: {
          stage: "llm",
          code: "llm_rate_limit",
          model: DEFAULT_SESSION_CONFIG.llmModels[0]!.model,
          modelIndex: 0,
          turnId: 1,
          reqGen: 1,
          action: "failover",
        },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "llm_rate_limit",
        message: `[failover model=${DEFAULT_SESSION_CONFIG.llmModels[0]!.model}] llm_rate_limit`,
        recoverable: true,
        at: 400,
      },
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "start_llm", turnId: 1, reqGen: 2, modelIndex: 1 },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 1 },
    ]);
  });

  it("#37 STAGE_ERROR (llm_tool_use_failed) THINKING retries once on same model then falls back", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      llmModelIndex: 0,
      toolUseRetried: false,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const r1 = reduceWithState(
      ctx,
      ev.stageError({ stage: "llm", code: "llm_tool_use_failed", recoverable: true, turnId: 1, reqGen: 1, at: 400 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r1.state.toolUseRetried).toBe(true);
    expect(r1.state.llmModelIndex).toBe(0);
    expect(r1.state.reqGen).toBe(2);
    expect(r1.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "stage_error",
        turnId: 1,
        details: {
          stage: "llm",
          code: "llm_tool_use_failed",
          model: DEFAULT_SESSION_CONFIG.llmModels[0]!.model,
          modelIndex: 0,
          turnId: 1,
          reqGen: 1,
          action: "retry",
        },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "llm_tool_use_failed",
        message: `[retry model=${DEFAULT_SESSION_CONFIG.llmModels[0]!.model}] llm_tool_use_failed`,
        recoverable: true,
        at: 400,
      },
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "start_llm", turnId: 1, reqGen: 2, modelIndex: 0 },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 1 },
    ]);

    const r2 = reduceWithState(
      r1.state,
      ev.stageError({ stage: "llm", code: "llm_tool_use_failed", recoverable: true, turnId: 1, reqGen: 2, at: 500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r2.state.state).toBe("SPEAKING");
    expect(r2.state.activeTurnId).toBe(2);
    expect(r2.effects).toContainEqual({
      type: "log",
      level: "warn",
      event: "stage_error",
      turnId: 1,
      details: {
        stage: "llm",
        code: "llm_tool_use_failed",
        model: DEFAULT_SESSION_CONFIG.llmModels[0]!.model,
        modelIndex: 0,
        turnId: 1,
        reqGen: 2,
        action: "fallback",
      },
    });
    expect(r2.effects.some((e) => e.type === "flush_turn_metrics" && e.outcome === "failed")).toBe(true);
  });

  it("#37 STAGE_ERROR (llm_tool_use_failed) THINKING on last llmModels entry retries once on same model", () => {
    const lastIdx = DEFAULT_SESSION_CONFIG.llmModels.length - 1;
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      llmModelIndex: lastIdx,
      toolUseRetried: false,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const r1 = reduceWithState(
      ctx,
      ev.stageError({
        stage: "llm",
        code: "llm_tool_use_failed",
        recoverable: true,
        preFirstToken: true,
        turnId: 1,
        reqGen: 1,
        at: 400,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r1.state.state).toBe("THINKING");
    expect(r1.state.toolUseRetried).toBe(true);
    expect(r1.state.llmModelIndex).toBe(lastIdx);
    expect(r1.state.reqGen).toBe(2);
    expect(r1.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "stage_error",
        turnId: 1,
        details: {
          stage: "llm",
          code: "llm_tool_use_failed",
          model: DEFAULT_SESSION_CONFIG.llmModels[lastIdx]!.model,
          modelIndex: lastIdx,
          turnId: 1,
          reqGen: 1,
          action: "retry",
        },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "llm_tool_use_failed",
        message: `[retry model=${DEFAULT_SESSION_CONFIG.llmModels[lastIdx]!.model}] llm_tool_use_failed`,
        recoverable: true,
        at: 400,
      },
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "start_llm", turnId: 1, reqGen: 2, modelIndex: lastIdx },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 1 },
    ]);
  });

  it("#37 STAGE_ERROR (llm_tool_use_failed, preFirstToken false) THINKING retries once on same model", () => {
    expect(DEFAULT_SESSION_CONFIG.llmModels.length).toBeGreaterThan(1);
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      llmModelIndex: 0,
      toolUseRetried: false,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const r1 = reduceWithState(
      ctx,
      ev.stageError({
        stage: "llm",
        code: "llm_tool_use_failed",
        recoverable: true,
        preFirstToken: false,
        turnId: 1,
        reqGen: 1,
        at: 400,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r1.state.state).toBe("THINKING");
    expect(r1.state.toolUseRetried).toBe(true);
    expect(r1.state.llmModelIndex).toBe(0);
    expect(r1.state.reqGen).toBe(2);
    expect(r1.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "stage_error",
        turnId: 1,
        details: {
          stage: "llm",
          code: "llm_tool_use_failed",
          model: DEFAULT_SESSION_CONFIG.llmModels[0]!.model,
          modelIndex: 0,
          turnId: 1,
          reqGen: 1,
          action: "retry",
        },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "llm_tool_use_failed",
        message: `[retry model=${DEFAULT_SESSION_CONFIG.llmModels[0]!.model}] llm_tool_use_failed`,
        recoverable: true,
        at: 400,
      },
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "start_llm", turnId: 1, reqGen: 2, modelIndex: 0 },
      { type: "schedule_timeout", key: "llm_first_token", delayMs: 2000, gen: 2, turnId: 1 },
    ]);
  });

  it("#37 STAGE_ERROR (recoverable, tts open) SPEAKING reply aborts with clearTts=true and plays fallback", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      timerGen: { tts_stall: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.stageError({ stage: "tts", code: "tts_drop", recoverable: true, turnId: 1, reqGen: 1, at: 600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.effects[0]).toEqual({ type: "abort_turn", turnId: 1, reqGen: 2, clearTts: true });
    expect(res.effects[5]).toEqual({ type: "flush_turn_metrics", turnId: 1, outcome: "failed", interrupted: false });
  });

  it("#37 STAGE_ERROR (recoverable, vad) SPEAKING clip logs/sends/persists without replacing clip", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "clip",
    });
    const res = reduceWithState(
      ctx,
      ev.stageError({ stage: "vad", code: "vad_inference_error", recoverable: true, at: 600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects.map((e) => e.type)).toEqual(["log", "send_error", "persist_error"]);
  });

  it("#37 STAGE_ERROR (recoverable, stt/llm/tool/tts closed) logs late_stage_error and persists without state change (G10)", () => {
    const sttClosedInThinking = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
    });
    const rStt = reduceWithState(
      sttClosedInThinking,
      ev.stageError({ stage: "stt", code: "stt_drop", recoverable: true, at: 610 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(rStt.state).toBe(sttClosedInThinking);
    expect(rStt.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "late_stage_error",
        turnId: 1,
        details: { stage: "stt", code: "stt_drop", turnId: 1, reqGen: 1 },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "stt",
        code: "stt_drop",
        message: "stt_drop",
        recoverable: true,
        at: 610,
      },
    ]);

    const llmClosedInSpeaking = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
    });
    const rLlm = reduceWithState(
      llmClosedInSpeaking,
      ev.stageError({ stage: "llm", code: "llm_stream_error", recoverable: true, turnId: 1, reqGen: 1, at: 620 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(rLlm.state).toBe(llmClosedInSpeaking);
    expect(rLlm.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "late_stage_error",
        turnId: 1,
        details: { stage: "llm", code: "llm_stream_error", turnId: 1, reqGen: 1 },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "llm_stream_error",
        message: "llm_stream_error",
        recoverable: true,
        at: 620,
      },
    ]);

    const toolClosedInThinking = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      pendingToolCallIds: [],
    });
    const rTool = reduceWithState(
      toolClosedInThinking,
      ev.stageError({ stage: "tool", code: "tool_error", recoverable: true, turnId: 1, reqGen: 1, at: 630 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(rTool.state).toBe(toolClosedInThinking);
    expect(rTool.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "late_stage_error",
        turnId: 1,
        details: { stage: "tool", code: "tool_error", turnId: 1, reqGen: 1 },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "tool",
        code: "tool_error",
        message: "tool_error",
        recoverable: true,
        at: 630,
      },
    ]);

    const ttsClosedInThinking = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      ttsFirstFlushAt: null,
    });
    const rTts1 = reduceWithState(
      ttsClosedInThinking,
      ev.stageError({ stage: "tts", code: "tts_ws_error", recoverable: true, turnId: 1, reqGen: 1, at: 640 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(rTts1.state).toBe(ttsClosedInThinking);
    expect(rTts1.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "late_stage_error",
        turnId: 1,
        details: { stage: "tts", code: "tts_ws_error", turnId: 1, reqGen: 1 },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "tts",
        code: "tts_ws_error",
        message: "tts_ws_error",
        recoverable: true,
        at: 640,
      },
    ]);

    const ttsClosedAfterDone = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 1,
      replyAudioMsTotal: 1000,
    });
    const rTts2 = reduceWithState(
      ttsClosedAfterDone,
      ev.stageError({ stage: "tts", code: "tts_error", recoverable: true, turnId: 1, reqGen: 1, at: 650 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(rTts2.state).toBe(ttsClosedAfterDone);
    expect(rTts2.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "late_stage_error",
        turnId: 1,
        details: { stage: "tts", code: "tts_error", turnId: 1, reqGen: 1 },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "tts",
        code: "tts_error",
        message: "tts_error",
        recoverable: true,
        at: 650,
      },
    ]);
  });

  it("#37 STAGE_ERROR (tool_use_failed) shrunk property sequence during tool phase logs late_stage_error without scheduling llm_first_token (G10)", () => {
    let state = createInitialContext("sess-g10", DEFAULT_SESSION_CONFIG);
    const seq = [
      ev.sessionStart({ at: 1000 }),
      ev.prewarmDone(1000),
      ev.micFrame(640, 1000),
      ev.micFrame(640, 1000),
      ev.vadSpeechConfirm({ at: 1000 }),
      ev.vadEnd({ turnId: 1, t0Seq: 2, at: 1000 }),
      ev.micFrame(640, 1000),
      ev.sttFinal({ turnId: 1, text: "hello there", fromFinalize: true, at: 1000 }),
      ev.llmToolCall({ turnId: 1, reqGen: 1, calls: [{ callId: "c-1", name: "get_order_status" }], at: 1000 }),
    ];
    for (const event of seq) {
      state = reduceWithState(state, event, DEFAULT_SESSION_CONFIG).state;
    }
    expect(state.state).toBe("THINKING");
    expect(state.pendingToolCallIds).toEqual(["c-1"]);

    const res = reduceWithState(
      state,
      ev.stageError({
        stage: "llm",
        code: "llm_tool_use_failed",
        recoverable: true,
        preFirstToken: false,
        turnId: 1,
        reqGen: 1,
        at: 1000,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(state);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "late_stage_error",
        turnId: 1,
        details: { stage: "llm", code: "llm_tool_use_failed", turnId: 1, reqGen: 1 },
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "llm",
        code: "llm_tool_use_failed",
        message: "llm_tool_use_failed",
        recoverable: true,
        at: 1000,
      },
    ]);
  });

  it("#37 STAGE_ERROR (stt) carrying non-owner activeTurnId returns stale_event (G15)", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      captureTurnId: 2,
      captureOrigin: "playback",
      reqGen: 2,
    });
    const res = reduceWithState(
      ctx,
      ev.stageError({ stage: "stt", code: "stt_error", recoverable: true, turnId: 1, at: 600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "stale_event",
        details: { eventType: "STAGE_ERROR", receivedTurnId: 1 },
      },
    ]);
  });

  it.each(["llm", "tool", "tts"] as const)(
    "#37 STAGE_ERROR (%s) carrying non-owner captureTurnId returns stale_event (G15)",
    (stage) => {
      const ctx = makeContext({
        state: "THINKING",
        activeTurnId: 1,
        activeTurnKind: "reply",
        captureTurnId: 2,
        captureOrigin: "playback",
        reqGen: 2,
      });
      const res = reduceWithState(
        ctx,
        ev.stageError({
          stage,
          code: "llm_tool_use_failed",
          recoverable: true,
          turnId: 2,
          reqGen: 2,
          at: 600,
        }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([
        {
          type: "log",
          level: "debug",
          event: "stale_event",
          details: { eventType: "STAGE_ERROR", receivedTurnId: 2 },
        },
      ]);
    },
  );

  it.each(["llm", "tool", "tts"] as const)(
    "#37 STAGE_ERROR (%s) in LISTENING with activeTurnId null returns stale_event (G15)",
    (stage) => {
      const ctx = makeContext({
        state: "LISTENING",
        captureTurnId: 2,
        captureOrigin: "listening",
        reqGen: 2,
      });
      const res = reduceWithState(
        ctx,
        ev.stageError({ stage, code: "llm_error", recoverable: true, turnId: 2, reqGen: 2, at: 600 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([
        {
          type: "log",
          level: "debug",
          event: "stale_event",
          details: { eventType: "STAGE_ERROR", receivedTurnId: 2 },
        },
      ]);
    },
  );

  // Row 38: STAGE_ERROR (recoverable: false) across all non-ENDED states
  it.each<SessionState>(["IDLE", "LISTENING", "THINKING", "SPEAKING"])(
    "#38 STAGE_ERROR (fatal) %s -> ENDED (error -> state(ENDED) -> call_ended -> close 1011)",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: st === "THINKING" || st === "SPEAKING" ? 1 : null,
        activeTurnKind: st === "THINKING" || st === "SPEAKING" ? "reply" : null,
        reqGen: 1,
        timerGen: { silence: 1, max_call: 1, llm_first_token: 1, llm_budget: 1, tts_stall: 1 },
      });
      const res = reduceWithState(
        ctx,
        ev.stageError(
          st === "THINKING" || st === "SPEAKING"
            ? { stage: "llm", code: "llm_auth_error", recoverable: false, turnId: 1, reqGen: 1, at: 700 }
            : { stage: "stt", code: "stt_auth_error", recoverable: false, at: 700 },
        ),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state.state).toBe("ENDED");
      expect(res.silentEnd).toBeUndefined();
      const types = res.effects.map((e) => e.type);
      const errIdx = types.indexOf("send_error");
      const stateIdx = types.indexOf("send_state");
      const endIdx = types.indexOf("send_call_ended");
      const closeIdx = types.indexOf("close_ws");
      expect(errIdx).toBeGreaterThan(-1);
      expect(errIdx).toBeLessThan(stateIdx);
      expect(stateIdx).toBeLessThan(endIdx);
      expect(endIdx).toBeLessThan(closeIdx);
      expect(res.effects[closeIdx]).toEqual({ type: "close_ws", code: 1011 });
      if (st === "THINKING" || st === "SPEAKING") {
        expect(res.effects.some((e) => e.type === "flush_turn_metrics" && e.outcome === "aborted")).toBe(true);
      }
    },
  );

  // Row 39: STT_DROP
  it("#39 STT_DROP LISTENING mid-speech sends error and defers flush + fallback until VAD_END (G11/A6)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      nextTurnId: 2,
      sttTurnOpen: true,
      speechInProgress: true,
    });
    const res1 = reduceWithState(ctx, ev.sttDrop({ at: 800 }), DEFAULT_SESSION_CONFIG);
    expect(res1.state.state).toBe("LISTENING");
    expect(res1.state.fallbackPending).toBe(true);
    expect(res1.state.fallbackDeferredSource).toBe("stt_drop");
    expect(res1.effects).toEqual([
      { type: "log", level: "warn", event: "stt_drop", turnId: 1, details: { code: "stt_drop" } },
      { type: "send_error", code: "stt_drop", stage: "stt", message: "stt socket closed", recoverable: true },
      { type: "persist_error", turnId: 1, stage: "stt", code: "stt_drop", message: "stt socket closed", recoverable: true, at: 800 },
    ]);

    const res2 = reduceWithState(
      res1.state,
      ev.vadEnd({ turnId: 1, at: 900 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res2.state.state).toBe("SPEAKING");
    expect(res2.state.activeTurnId).toBe(2);
    expect(res2.effects.some((e) => e.type === "flush_turn_metrics" && e.turnId === 1 && e.outcome === "failed")).toBe(true);
    expect(res2.effects.some((e) => e.type === "send_clip" && e.clip === "fallback")).toBe(true);
  });

  it("#39 STT_DROP LISTENING (!speechInProgress, sttTurnOpen=true) sends error, flushes failed with nullT0Seq, plays fallback immediately", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      nextTurnId: 2,
      sttTurnOpen: true,
      speechInProgress: false,
    });
    const res = reduceWithState(ctx, ev.sttDrop({ at: 800 }), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.effects[1]).toMatchObject({ type: "send_error", code: "stt_drop", stage: "stt", recoverable: true });
    expect(res.effects[3]).toMatchObject({ type: "flush_turn_metrics", turnId: 1, outcome: "failed", nullT0Seq: true });
  });

  it("#39 STT_DROP LISTENING while fallbackPending=true runs error effects without queueing a second clip (A5)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      speechInProgress: true,
      fallbackPending: true,
      fallbackDeferredSource: "stage_error",
    });
    const res = reduceWithState(ctx, ev.sttDrop({ at: 800 }), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.fallbackPending).toBe(true);
    expect(res.state.fallbackDeferredSource).toBe("stage_error");
    expect(res.effects).toEqual([
      { type: "log", level: "warn", event: "stt_drop", turnId: 1, details: { code: "stt_drop" } },
      { type: "send_error", code: "stt_drop", stage: "stt", message: "stt socket closed", recoverable: true },
      { type: "persist_error", turnId: 1, stage: "stt", code: "stt_drop", message: "stt socket closed", recoverable: true, at: 800 },
    ]);
  });

  it.each<SessionState>(["THINKING", "SPEAKING"])(
    "#39 STT_DROP %s logs stt_drop only",
    (st) => {
      const ctx = makeContext({ state: st, activeTurnId: 1, activeTurnKind: "reply" });
      const res = reduceWithState(ctx, ev.sttDrop({ at: 800 }), DEFAULT_SESSION_CONFIG);
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([
        { type: "log", level: "warn", event: "stt_drop", details: { code: "stt_drop" } },
      ]);
    },
  );

  it("#39 STT_DROP SPEAKING during goodbye clip logs goodbye_ignored", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "clip",
      goodbyeTurnId: 2,
      goodbyeEndReason: "user_end_call",
    });
    const res = reduceWithState(ctx, ev.sttDrop({ at: 800 }), DEFAULT_SESSION_CONFIG);
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      { type: "log", level: "debug", event: "goodbye_ignored", details: { eventType: "STT_DROP" } },
    ]);
  });

  it("#39 STT_DROP ignored in IDLE", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = reduceWithState(ctx, ev.sttDrop({ at: 800 }), DEFAULT_SESSION_CONFIG);
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 40: TTS_DROP
  it("#40 TTS_DROP THINKING aborts turn, flushes failed, plays fallback", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(ctx, ev.ttsDrop({ at: 900 }), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.effects.some((e) => e.type === "flush_turn_metrics" && e.outcome === "failed")).toBe(true);
    expect(res.effects.some((e) => e.type === "send_clip" && e.clip === "fallback")).toBe(true);
    expect(res.effects.find((e) => e.type === "persist_error")).toEqual({
      type: "persist_error",
      turnId: 1,
      stage: "tts",
      code: "tts_drop",
      message: "tts socket closed",
      recoverable: true,
      at: 900,
    });
  });

  it("#40 TTS_DROP SPEAKING reply aborts with clearTts=true, flushes failed, plays fallback", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      timerGen: { tts_stall: 1 },
    });
    const res = reduceWithState(ctx, ev.ttsDrop({ at: 900 }), DEFAULT_SESSION_CONFIG);
    expect(res.state.activeTurnId).toBe(2);
    expect(res.effects[0]).toEqual({ type: "abort_turn", turnId: 1, reqGen: 2, clearTts: true });
    expect(res.effects.some((e) => e.type === "flush_turn_metrics" && e.outcome === "failed")).toBe(true);
    expect(res.effects.find((e) => e.type === "persist_error")).toEqual({
      type: "persist_error",
      turnId: 1,
      stage: "tts",
      code: "tts_drop",
      message: "tts socket closed",
      recoverable: true,
      at: 900,
    });
  });

  it("#40 TTS_DROP LISTENING and SPEAKING clip persist errors without changing state", () => {
    const listening = makeContext({ state: "LISTENING", captureTurnId: 1, sttTurnOpen: true });
    const resListening = reduceWithState(listening, ev.ttsDrop({ at: 910 }), DEFAULT_SESSION_CONFIG);
    expect(resListening.state).toBe(listening);
    expect(resListening.effects.find((e) => e.type === "persist_error")).toEqual({
      type: "persist_error",
      turnId: 1,
      stage: "tts",
      code: "tts_drop",
      message: "tts socket closed",
      recoverable: true,
      at: 910,
    });

    const speakingClip = makeContext({ state: "SPEAKING", activeTurnId: 2, activeTurnKind: "clip" });
    const resClip = reduceWithState(speakingClip, ev.ttsDrop({ at: 920 }), DEFAULT_SESSION_CONFIG);
    expect(resClip.state).toBe(speakingClip);
    expect(resClip.effects.find((e) => e.type === "persist_error")).toEqual({
      type: "persist_error",
      turnId: 2,
      stage: "tts",
      code: "tts_drop",
      message: "tts socket closed",
      recoverable: true,
      at: 920,
    });
  });

  it("#40 TTS_DROP ignored in IDLE", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = reduceWithState(ctx, ev.ttsDrop({ at: 900 }), DEFAULT_SESSION_CONFIG);
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 41: TTS_FLUSH_WARNING
  it("#41 TTS_FLUSH_WARNING ignored in IDLE", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = reduceWithState(ctx, ev.ttsFlushWarning(950), DEFAULT_SESSION_CONFIG);
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  it.each<SessionState>(["LISTENING", "THINKING", "SPEAKING"])(
    "#41 TTS_FLUSH_WARNING %s logs tts_flush_limited",
    (st) => {
      const ctx = makeContext({ state: st });
      const res = reduceWithState(ctx, ev.ttsFlushWarning(950), DEFAULT_SESSION_CONFIG);
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([{ type: "log", level: "warn", event: "tts_flush_limited" }]);
    },
  );

  // Row 42: END_CALL
  it.each<SessionState>(["IDLE", "LISTENING", "THINKING", "SPEAKING"])(
    "#42 END_CALL %s -> ENDED (state(ENDED) -> call_ended(user_end_call) -> close 1000)",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: st === "THINKING" || st === "SPEAKING" ? 1 : null,
        activeTurnKind: st === "THINKING" || st === "SPEAKING" ? "reply" : null,
        captureTurnId: st === "LISTENING" ? 1 : null,
        turnUserText: st === "LISTENING" ? "partial carried" : "",
        reqGen: 1,
        timerGen: { silence: 1, max_call: 1, llm_first_token: 1, tts_stall: 1 },
      });
      const res = reduceWithState(ctx, ev.endCall(1000), DEFAULT_SESSION_CONFIG);
      expect(res.state.state).toBe("ENDED");
      expect(res.silentEnd).toBeUndefined();
      expect(res.effects.slice(-3)).toEqual([
        { type: "send_state", state: "ENDED" },
        { type: "send_call_ended", reason: "user_end_call" },
        { type: "close_ws", code: 1000 },
      ]);
      if (st !== "IDLE") {
        expect(res.effects.some((e) => e.type === "flush_turn_metrics" && e.outcome === "aborted")).toBe(true);
      }
    },
  );

  it("#42 END_CALL SPEAKING (goodbyeEndReason=silence_timeout) cancels goodbye_close and max_call", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "clip",
      goodbyeTurnId: 2,
      goodbyeEndReason: "silence_timeout",
      timerGen: { goodbye_close: 1, max_call: 1 },
    });
    const res = reduceWithState(ctx, ev.endCall(1000), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("ENDED");
    expect(res.effects).toContainEqual({
      type: "cancel_timeout",
      key: "goodbye_close",
      gen: 1,
    });
    expect(res.effects).toContainEqual({
      type: "cancel_timeout",
      key: "max_call",
      gen: 1,
    });
  });

  // Row 43: WS_CLOSE
  it.each<SessionState>(["IDLE", "LISTENING", "THINKING", "SPEAKING"])(
    "#43 WS_CLOSE %s -> ENDED (silentEnd, zero client emits, ws_drop)",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: st === "THINKING" || st === "SPEAKING" ? 1 : null,
        activeTurnKind: st === "THINKING" || st === "SPEAKING" ? "reply" : null,
        reqGen: 1,
      });
      const res = reduceWithState(ctx, ev.wsClose(1100), DEFAULT_SESSION_CONFIG);
      expect(res.state.state).toBe("ENDED");
      expect(res.silentEnd).toBe(true);
      expect(res.effects.some((e) => e.type.startsWith("send_"))).toBe(false);
      expect(res.effects.some((e) => e.type === "close_ws")).toBe(false);
      expect(res.effects.slice(-2)).toEqual([
        { type: "close_providers" },
        { type: "persist_session_end", reason: "ws_drop", at: 1100 },
      ]);
    },
  );

  // Row 44: TIMEOUT(ack_end)
  it("#44 TIMEOUT(ack_end) THINKING (playback capture, speechInProgress) sets echoSuspect and ref", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      ackSentForTurn: true,
      ackPlaying: true,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      timerGen: { ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "ack_end", turnId: 1, gen: 1, at: 2600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.ackPlaying).toBe(false);
    expect(res.state.echoSuspect).toBe(true);
    expect(res.effects).toEqual([{ type: "set_echo_reference", turnId: 2, refAt: 2600 }]);
  });

  it("#44 TIMEOUT(ack_end) THINKING (playback capture, !speechInProgress, heldFinalText) discards capture and logs held_final_discarded", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      ackSentForTurn: true,
      ackPlaying: true,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: false,
      heldFinalText: "echo text",
      timerGen: { ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "ack_end", turnId: 1, gen: 1, at: 2600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.ackPlaying).toBe(false);
    expect(res.state.captureTurnId).toBeNull();
    expect(res.state.heldFinalText).toBe("");
    expect(res.effects).toEqual([
      { type: "log", level: "debug", event: "held_final_discarded", turnId: 2 },
    ]);
  });

  it("#44 TIMEOUT(ack_end) THINKING (no playback capture) clears ackPlaying only", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      ackSentForTurn: true,
      ackPlaying: true,
      timerGen: { ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.timeout({ key: "ack_end", turnId: 1, gen: 1, at: 2600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.ackPlaying).toBe(false);
    expect(res.effects).toEqual([]);
  });

  it.each<{ readonly ctx: SessionContext; readonly key: TimeoutKey }>([
    { ctx: makeContext({ state: "IDLE" }), key: "stt_final" },
    { ctx: makeContext({ state: "IDLE" }), key: "llm_first_token" },
    { ctx: makeContext({ state: "IDLE" }), key: "llm_budget" },
    { ctx: makeContext({ state: "IDLE" }), key: "tool" },
    { ctx: makeContext({ state: "IDLE" }), key: "tts_first_audio" },
    { ctx: makeContext({ state: "IDLE" }), key: "tts_stall" },
    { ctx: makeContext({ state: "IDLE" }), key: "goodbye_close" },
    { ctx: makeContext({ state: "IDLE" }), key: "silence" },
    { ctx: makeContext({ state: "IDLE" }), key: "max_call" },
    { ctx: makeContext({ state: "IDLE" }), key: "ack_end" },
  ])("#28-36/#44 TIMEOUT($key) ignored in IDLE", ({ ctx, key }) => {
    const res = reduceWithState(
      ctx,
      ev.timeout({ key, gen: 1, turnId: 1, at: 9999 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  it.each<{ readonly ctx: SessionContext; readonly key: TimeoutKey }>([
    { ctx: makeContext({ state: "ENDED" }), key: "stt_final" },
    { ctx: makeContext({ state: "ENDED" }), key: "llm_first_token" },
    { ctx: makeContext({ state: "ENDED" }), key: "llm_budget" },
    { ctx: makeContext({ state: "ENDED" }), key: "tool" },
    { ctx: makeContext({ state: "ENDED" }), key: "tts_first_audio" },
    { ctx: makeContext({ state: "ENDED" }), key: "tts_stall" },
    { ctx: makeContext({ state: "ENDED" }), key: "goodbye_close" },
    { ctx: makeContext({ state: "ENDED" }), key: "silence" },
    { ctx: makeContext({ state: "ENDED" }), key: "max_call" },
    { ctx: makeContext({ state: "ENDED" }), key: "ack_end" },
  ])("#28-36/#44 TIMEOUT($key) ignored in ENDED", ({ ctx, key }) => {
    const res = reduceWithState(
      ctx,
      ev.timeout({ key, gen: 1, turnId: 1, at: 9999 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });
});
