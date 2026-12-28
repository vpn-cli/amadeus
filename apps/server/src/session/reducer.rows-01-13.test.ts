import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import { reduce } from "./reducer.js";
import type { ReducerEvent, SessionContext, SessionState, TimeoutKey } from "./types.js";

const ACTIVE_STATES: readonly SessionState[] = [
  "LISTENING",
  "THINKING",
  "SPEAKING",
];

describe("session reducer — scope & stale guards (R3, R7, R14, N4)", () => {
  it("stale captureTurnId leaves state unchanged and emits 1 debug stale_event log", () => {
    const ctx = makeContext({ state: "LISTENING", captureTurnId: 2, captureOrigin: "listening" });
    const res = reduce(ctx, ev.vadEnd({ turnId: 1, at: 1000 }), DEFAULT_SESSION_CONFIG);
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "stale_event",
        details: { eventType: "VAD_END", receivedTurnId: 1 },
      },
    ]);
  });

  it("stale VAD_SPEECH_CONFIRM with mismatched turnId logs stale_event", () => {
    const ctx = makeContext({ state: "LISTENING", captureTurnId: 2, captureOrigin: "listening" });
    const res = reduce(ctx, ev.vadSpeechConfirm({ turnId: 1, at: 1000 }), DEFAULT_SESSION_CONFIG);
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "stale_event",
        details: { eventType: "VAD_SPEECH_CONFIRM", receivedTurnId: 1 },
      },
    ]);
  });

  it("stale activeTurnId on PLAYBACK_DONE and INTERRUPT logs stale_event", () => {
    const ctx = makeContext({ state: "SPEAKING", activeTurnId: 3, activeTurnKind: "reply" });
    const res1 = reduce(ctx, ev.playbackDone({ turnId: 2, at: 1000 }), DEFAULT_SESSION_CONFIG);
    expect(res1.state).toBe(ctx);
    expect(res1.effects[0]).toMatchObject({
      type: "log",
      level: "debug",
      event: "stale_event",
      details: { eventType: "PLAYBACK_DONE", receivedTurnId: 2 },
    });

    const res2 = reduce(ctx, ev.interrupt({ turnId: 2, playedMs: 200, at: 1010 }), DEFAULT_SESSION_CONFIG);
    expect(res2.state).toBe(ctx);
    expect(res2.effects[0]).toMatchObject({
      type: "log",
      level: "debug",
      event: "stale_event",
      details: { eventType: "INTERRUPT", receivedTurnId: 2 },
    });
  });

  it("stale reqGen on active-turn+reqGen events logs stale_event", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 2,
      activeTurnKind: "reply",
      reqGen: 3,
    });
    const events: readonly ReducerEvent[] = [
      ev.llmFirstToken({ turnId: 2, reqGen: 2, at: 100 }),
      ev.agentSentence({ turnId: 2, reqGen: 2, idx: 0, text: "Hi.", at: 110 }),
      ev.llmToolCall({ turnId: 2, reqGen: 2, calls: [{ callId: "c1", name: "get_order_status" }], at: 120 }),
      ev.toolResult({ turnId: 2, reqGen: 2, callId: "c1", at: 130 }),
      ev.ttsFirstFlush({ turnId: 2, reqGen: 2, at: 140 }),
      ev.ttsFlushed({ turnId: 2, reqGen: 2, audioMs: 400, at: 150 }),
      ev.llmDone({ turnId: 2, reqGen: 2, speakableChars: 3, at: 160 }),
      ev.firstAudio({ turnId: 2, reqGen: 2, at: 170 }),
      ev.ttsAudioChunk({ turnId: 2, reqGen: 2, at: 180 }),
      ev.ttsDone({ turnId: 2, reqGen: 2, totalBytes: 9600, at: 190 }),
    ];
    for (const e of events) {
      const res = reduce(ctx, e, DEFAULT_SESSION_CONFIG);
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([
        {
          type: "log",
          level: "debug",
          event: "stale_event",
          details: { eventType: e.type, receivedTurnId: 2 },
        },
      ]);
    }
  });

  it.each<TimeoutKey>([
    "stt_final",
    "llm_first_token",
    "llm_budget",
    "tool",
    "tts_first_audio",
    "tts_stall",
    "ack_end",
    "goodbye_close",
    "silence",
    "max_call",
  ])("stale TIMEOUT(%s) with mismatched timerGen logs stale_event", (key) => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 2,
      activeTurnKind: "reply",
      captureTurnId: 3,
      captureOrigin: "playback",
      timerGen: { [key]: 5 },
    });
    const turnId =
      key === "stt_final"
        ? 3
        : key === "silence" || key === "max_call" || key === "goodbye_close"
          ? undefined
          : 2;
    const res = reduce(
      ctx,
      ev.timeout({ key, gen: 4, ...(turnId !== undefined ? { turnId } : {}), at: 1000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "stale_event",
        details: {
          eventType: "TIMEOUT",
          ...(turnId !== undefined ? { receivedTurnId: turnId } : {}),
        },
      },
    ]);
  });

  it("stale STAGE_ERROR with mismatched turnId or reqGen logs stale_event", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 2,
      activeTurnKind: "reply",
      reqGen: 4,
    });
    const r1 = reduce(
      ctx,
      ev.stageError({ stage: "llm", code: "llm_rate_limit", recoverable: true, turnId: 1, reqGen: 4, at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r1.state).toBe(ctx);
    expect(r1.effects[0]).toMatchObject({ type: "log", level: "debug", event: "stale_event" });

    const r2 = reduce(
      ctx,
      ev.stageError({ stage: "llm", code: "llm_rate_limit", recoverable: true, turnId: 2, reqGen: 3, at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r2.state).toBe(ctx);
    expect(r2.effects[0]).toMatchObject({ type: "log", level: "debug", event: "stale_event" });
  });
});

describe("session reducer — rows 1–13", () => {
  // Row 1: SESSION_START (v=1)
  it("#1 SESSION_START IDLE -> IDLE starts prewarm", () => {
    const ctx = makeContext({ state: "IDLE", prewarming: false });
    const res = reduceWithState(
      ctx,
      ev.sessionStart({ timezone: "Asia/Kolkata", protocolVersion: 1, at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      timezone: "Asia/Kolkata",
      prewarming: true,
    });
    expect(res.effects).toEqual([{ type: "start_prewarm" }]);
  });

  it.each<SessionContext>([
    makeContext({ state: "IDLE", prewarming: true }),
    makeContext({ state: "LISTENING" }),
    makeContext({ state: "THINKING", activeTurnId: 1, activeTurnKind: "reply" }),
    makeContext({ state: "SPEAKING", activeTurnId: 1, activeTurnKind: "reply" }),
    makeContext({ state: "ENDED" }),
  ])("#1 SESSION_START ignored in $state (prewarming=$prewarming)", (ctx) => {
    const res = reduceWithState(
      ctx,
      ev.sessionStart({ protocolVersion: 1, at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 2: SESSION_START (v!==1)
  it("#2 SESSION_START (v!=1) IDLE -> ENDED (silentEnd)", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = reduceWithState(
      ctx,
      ev.sessionStart({ protocolVersion: 2, at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({ ...ctx, state: "ENDED", prewarming: false });
    expect(res.silentEnd).toBe(true);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "warn",
        event: "protocol_mismatch",
        details: { protocolVersion: 2 },
      },
      {
        type: "send_error",
        code: "protocol_mismatch",
        stage: "protocol",
        message: "Unsupported protocol_version",
        recoverable: false,
      },
      {
        type: "persist_error",
        turnId: null,
        stage: "protocol",
        code: "protocol_mismatch",
        message: "Unsupported protocol_version",
        recoverable: false,
        at: 100,
      },
      { type: "persist_session_end", reason: "protocol_error", at: 100 },
      { type: "close_ws", code: 1002 },
    ]);
  });

  it.each<SessionState>([...ACTIVE_STATES, "ENDED"])(
    "#2 SESSION_START (v!=1) ignored in %s",
    (st) => {
      const ctx = makeContext({ state: st });
      const res = reduceWithState(
        ctx,
        ev.sessionStart({ protocolVersion: 2, at: 100 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  // Row 3: PREWARM_DONE
  it("#3 PREWARM_DONE IDLE -> LISTENING", () => {
    const ctx = makeContext({ state: "IDLE", prewarming: true, timezone: "Asia/Kolkata" });
    const res = reduceWithState(ctx, ev.prewarmDone(200), DEFAULT_SESSION_CONFIG);
    expect(res.state).toEqual({
      ...ctx,
      state: "LISTENING",
      prewarming: false,
      timerGen: { ...ctx.timerGen, silence: 1, max_call: 1 },
    });
    expect(res.effects).toEqual([
      { type: "send_session_ready", sessionId: "sess-test", timezone: "Asia/Kolkata" },
      { type: "schedule_timeout", key: "max_call", delayMs: 600_000, gen: 1 },
      { type: "schedule_timeout", key: "silence", delayMs: 120_000, gen: 1 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it.each<SessionState>([...ACTIVE_STATES, "ENDED"])(
    "#3 PREWARM_DONE ignored in %s",
    (st) => {
      const ctx = makeContext({ state: st });
      const res = reduceWithState(ctx, ev.prewarmDone(200), DEFAULT_SESSION_CONFIG);
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  // Row 4: PREWARM_FAILED
  it("#4 PREWARM_FAILED IDLE -> ENDED (error -> state(ENDED) -> call_ended -> close 1011)", () => {
    const ctx = makeContext({ state: "IDLE", prewarming: true });
    const res = reduceWithState(
      ctx,
      ev.prewarmFailed({ stage: "tts", code: "timeout", message: "tts timeout", at: 300 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({ ...ctx, state: "ENDED", prewarming: false });
    expect(res.silentEnd).toBeUndefined();
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "error",
        event: "prewarm_failed",
        details: { stage: "tts", code: "timeout" },
      },
      {
        type: "send_error",
        code: "internal_error",
        stage: "tts",
        message: "tts timeout",
        recoverable: false,
      },
      {
        type: "persist_error",
        turnId: null,
        stage: "tts",
        code: "internal_error",
        message: "tts timeout",
        recoverable: false,
        at: 300,
      },
      { type: "persist_session_end", reason: "internal_error", at: 300 },
      { type: "send_state", state: "ENDED" },
      { type: "send_call_ended", reason: "internal_error" },
      { type: "close_ws", code: 1011 },
    ]);
  });

  it.each<SessionState>([...ACTIVE_STATES, "ENDED"])(
    "#4 PREWARM_FAILED ignored in %s",
    (st) => {
      const ctx = makeContext({ state: st });
      const res = reduceWithState(
        ctx,
        ev.prewarmFailed({ at: 300 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([]);
    },
  );

  // Row 5: MIC_FRAME (len !== 640)
  it("#5 MIC_FRAME (len!=640) IDLE -> ENDED (bad_sequence, silentEnd)", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = reduceWithState(ctx, ev.micFrame(320, 100), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("ENDED");
    expect(res.silentEnd).toBe(true);
    expect(res.effects).toEqual([
      { type: "log", level: "warn", event: "bad_sequence", details: { byteLength: 320 } },
      {
        type: "send_error",
        code: "bad_sequence",
        stage: "protocol",
        message: "Received mic audio before session_ready",
        recoverable: false,
      },
      {
        type: "persist_error",
        turnId: null,
        stage: "protocol",
        code: "bad_sequence",
        message: "Received mic audio before session_ready",
        recoverable: false,
        at: 100,
      },
      { type: "persist_session_end", reason: "protocol_error", at: 100 },
      { type: "close_ws", code: 1002 },
    ]);
  });

  it("#5 MIC_FRAME (len!=640) LISTENING (carried turnUserText) -> ENDED (bad_frame_size, silentEnd, generic abort)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      turnUserText: "carried prefix",
      speechInProgress: true,
      sttTurnOpen: true,
      timerGen: { max_call: 1 },
    });
    const res = reduceWithState(ctx, ev.micFrame(100, 500), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("ENDED");
    expect(res.state.captureTurnId).toBeNull();
    expect(res.state.turnUserText).toBe("");
    expect(res.silentEnd).toBe(true);
    expect(res.effects).toEqual([
      { type: "flush_turn_metrics", turnId: 2, outcome: "aborted", interrupted: false },
      { type: "cancel_timeout", key: "max_call", gen: 1 },
      { type: "log", level: "warn", event: "bad_frame_size", details: { byteLength: 100 } },
      {
        type: "send_error",
        code: "bad_frame_size",
        stage: "protocol",
        message: "Expected 640-byte mic audio frame",
        recoverable: false,
      },
      {
        type: "persist_error",
        turnId: 2,
        stage: "protocol",
        code: "bad_frame_size",
        message: "Expected 640-byte mic audio frame",
        recoverable: false,
        at: 500,
      },
      { type: "persist_session_end", reason: "protocol_error", at: 500 },
      { type: "close_providers" },
      { type: "close_ws", code: 1002 },
    ]);
  });

  it("#5 MIC_FRAME (len!=640) THINKING -> ENDED (abort_turn, cancel turn timers, flush aborted)", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      timerGen: {
        llm_first_token: 1,
        llm_budget: 1,
        tool: 0,
        tts_first_audio: 0,
        ack_end: 0,
        max_call: 1,
      },
    });
    const res = reduceWithState(ctx, ev.micFrame(639, 500), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("ENDED");
    expect(res.state.reqGen).toBe(3);
    expect(res.silentEnd).toBe(true);
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 3, clearTts: false },
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 0, turnId: 1 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "aborted", interrupted: false },
      { type: "cancel_timeout", key: "max_call", gen: 1 },
      { type: "log", level: "warn", event: "bad_frame_size", details: { byteLength: 639 } },
      {
        type: "send_error",
        code: "bad_frame_size",
        stage: "protocol",
        message: "Expected 640-byte mic audio frame",
        recoverable: false,
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "protocol",
        code: "bad_frame_size",
        message: "Expected 640-byte mic audio frame",
        recoverable: false,
        at: 500,
      },
      { type: "persist_session_end", reason: "protocol_error", at: 500 },
      { type: "close_providers" },
      { type: "close_ws", code: 1002 },
    ]);
  });

  it("#5 MIC_FRAME (len!=640) SPEAKING reply -> ENDED (clearTts: true, flush aborted)", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      reqGen: 2,
      timerGen: { tts_stall: 3, max_call: 1 },
    });
    const res = reduceWithState(ctx, ev.micFrame(642, 600), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("ENDED");
    expect(res.silentEnd).toBe(true);
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 3, clearTts: true },
      { type: "cancel_timeout", key: "tts_stall", gen: 3, turnId: 1 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "aborted", interrupted: false },
      { type: "cancel_timeout", key: "max_call", gen: 1 },
      { type: "log", level: "warn", event: "bad_frame_size", details: { byteLength: 642 } },
      {
        type: "send_error",
        code: "bad_frame_size",
        stage: "protocol",
        message: "Expected 640-byte mic audio frame",
        recoverable: false,
      },
      {
        type: "persist_error",
        turnId: 1,
        stage: "protocol",
        code: "bad_frame_size",
        message: "Expected 640-byte mic audio frame",
        recoverable: false,
        at: 600,
      },
      { type: "persist_session_end", reason: "protocol_error", at: 600 },
      { type: "close_providers" },
      { type: "close_ws", code: 1002 },
    ]);
  });

  it("#5 MIC_FRAME (len!=640) ignored in ENDED", () => {
    const ctx = makeContext({ state: "ENDED" });
    const res = reduceWithState(ctx, ev.micFrame(10, 100), DEFAULT_SESSION_CONFIG);
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 6: MIC_FRAME (len=640, gap > micStallMs)
  it("#6 MIC_FRAME (gap > 500ms) IDLE -> ENDED (bad_sequence, silentEnd)", () => {
    const ctx = makeContext({ state: "IDLE", lastMicAt: 100 });
    const res = reduceWithState(ctx, ev.micFrame(640, 700), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("ENDED");
    expect(res.silentEnd).toBe(true);
    expect(res.effects[1]).toMatchObject({ type: "send_error", code: "bad_sequence" });
    expect(res.effects.at(-1)).toEqual({ type: "close_ws", code: 1002 });
  });

  it.each<SessionState>(ACTIVE_STATES)(
    "#6 MIC_FRAME (gap > 500ms) %s logs mic_stall and feeds VAD + STT when sttTurnOpen",
    (st) => {
      const ctx = makeContext({
        state: st,
        lastMicAt: 1000,
        micSeq: 5,
        sttTurnOpen: true,
      });
      const res = reduceWithState(ctx, ev.micFrame(640, 1600), DEFAULT_SESSION_CONFIG);
      expect(res.state).toEqual({
        ...ctx,
        micSeq: 6,
        lastMicAt: 1600,
      });
      expect(res.effects).toEqual([
        { type: "log", level: "warn", event: "mic_stall", details: { gapMs: 600 } },
        { type: "feed_vad", micSeq: 5, at: 1600 },
        { type: "feed_stt", micSeq: 5 },
      ]);
    },
  );

  // Row 7: MIC_FRAME (len=640, normal)
  it.each<SessionState>(ACTIVE_STATES)(
    "#7 MIC_FRAME (normal) %s increments micSeq and feeds VAD only when !sttTurnOpen",
    (st) => {
      const ctx = makeContext({
        state: st,
        lastMicAt: 1000,
        micSeq: 2,
        sttTurnOpen: false,
      });
      const res = reduceWithState(ctx, ev.micFrame(640, 1020), DEFAULT_SESSION_CONFIG);
      expect(res.state).toEqual({ ...ctx, micSeq: 3, lastMicAt: 1020 });
      expect(res.effects).toEqual([{ type: "feed_vad", micSeq: 2, at: 1020 }]);
    },
  );

  it("#7 MIC_FRAME (normal) ignored in ENDED", () => {
    const ctx = makeContext({ state: "ENDED" });
    const res = reduceWithState(ctx, ev.micFrame(640, 1020), DEFAULT_SESSION_CONFIG);
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 8: VAD_SPEECH_CONFIRM
  it("#8 VAD_SPEECH_CONFIRM LISTENING allocates captureTurnId, cancels silence, bursts pre-roll", () => {
    const ctx = makeContext({
      state: "LISTENING",
      nextTurnId: 1,
      timerGen: { silence: 2, max_call: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.vadSpeechConfirm({ at: 2000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      captureTurnId: 1,
      captureOrigin: "listening",
      captureStartedAt: 1744,
      nextTurnId: 2,
      speechInProgress: true,
      sttTurnOpen: true,
    });
    expect(res.effects).toEqual([
      { type: "burst_stt_preroll", turnId: 1 },
      { type: "cancel_timeout", key: "silence", gen: 2 },
    ]);
  });

  it("#8 VAD_SPEECH_CONFIRM THINKING (ackPlaying=true) opens playback capture without aborting", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      ackSentForTurn: true,
      ackPlaying: true,
      turnUserText: "check order 1042",
    });
    const res = reduceWithState(
      ctx,
      ev.vadSpeechConfirm({ at: 2500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      captureTurnId: 2,
      captureOrigin: "playback",
      nextTurnId: 3,
      speechInProgress: true,
      sttTurnOpen: true,
    });
    expect(res.effects).toEqual([{ type: "burst_stt_preroll", turnId: 2 }]);
  });

  it("#8 VAD_SPEECH_CONFIRM THINKING (!ackPlaying, !ackSentForTurn) -> LISTENING reuses activeTurnId and carries turnUserText", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      ackSentForTurn: false,
      ackPlaying: false,
      turnUserText: "hello",
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.vadSpeechConfirm({ at: 2600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      state: "LISTENING",
      activeTurnId: null,
      activeTurnKind: null,
      captureTurnId: 1,
      captureOrigin: "listening",
      nextTurnId: 2,
      turnUserText: "hello",
      speechInProgress: true,
      sttTurnOpen: true,
      reqGen: 2,
      llmPhaseStartedAt: null,
    });
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 2, clearTts: false },
      { type: "cancel_timeout", key: "llm_first_token", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 1, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 0, turnId: 1 },
      { type: "burst_stt_preroll", turnId: 1 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("#8 VAD_SPEECH_CONFIRM THINKING (!ackPlaying, ackSentForTurn=true) -> LISTENING allocates fresh id, flushes aborted (excludeFromHistory), carries text", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 2,
      ackSentForTurn: true,
      ackPlaying: false,
      turnUserText: "check order 1042",
      timerGen: { llm_first_token: 2, llm_budget: 2, ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.vadSpeechConfirm({ at: 2700 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.captureTurnId).toBe(2);
    expect(res.state.nextTurnId).toBe(3);
    expect(res.state.turnUserText).toBe("check order 1042");
    expect(res.state.ackSentForTurn).toBe(false);
    expect(res.effects).toEqual([
      { type: "abort_turn", turnId: 1, reqGen: 3, clearTts: false },
      { type: "cancel_timeout", key: "llm_first_token", gen: 2, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 2, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 1, turnId: 1 },
      {
        type: "flush_turn_metrics",
        turnId: 1,
        outcome: "aborted",
        interrupted: false,
        excludeFromHistory: true,
      },
      { type: "burst_stt_preroll", turnId: 2 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("#8 VAD_SPEECH_CONFIRM SPEAKING opens playback capture without abort", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
    });
    const res = reduceWithState(
      ctx,
      ev.vadSpeechConfirm({ at: 3000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      captureTurnId: 2,
      captureOrigin: "playback",
      nextTurnId: 3,
      speechInProgress: true,
      sttTurnOpen: true,
    });
    expect(res.effects).toEqual([{ type: "burst_stt_preroll", turnId: 2 }]);
  });

  it.each<SessionContext>([
    makeContext({ state: "IDLE" }),
    makeContext({ state: "SPEAKING", activeTurnId: 5, activeTurnKind: "clip", goodbyeTurnId: 5 }),
    makeContext({ state: "ENDED" }),
  ])("#8 VAD_SPEECH_CONFIRM ignored in $state (goodbye=$goodbyeTurnId)", (ctx) => {
    const res = reduceWithState(
      ctx,
      ev.vadSpeechConfirm({ at: 3000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 9: VOICED_AFTER_REF
  it("#9 VOICED_AFTER_REF LISTENING clears echoSuspect and flushes bufferedPartials", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "playback",
      echoSuspect: true,
      speechInProgress: true,
      sttTurnOpen: true,
      bufferedPartials: ["hi", "hi there"],
    });
    const res = reduceWithState(
      ctx,
      ev.voicedAfterRef({ captureTurnId: 2, voicedAfterMs: 120, at: 3100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      echoSuspect: false,
      bufferedPartials: [],
    });
    expect(res.effects).toEqual([
      { type: "send_transcript_partial", turnId: 2, text: "hi" },
      { type: "send_transcript_partial", turnId: 2, text: "hi there" },
    ]);
  });

  it("#9 VOICED_AFTER_REF THINKING (echoSuspect=true) -> LISTENING flushes partials and aborts-and-merges", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      captureTurnId: 2,
      captureOrigin: "playback",
      echoSuspect: true,
      ackSentForTurn: true,
      ackPlaying: false,
      turnUserText: "check order",
      bufferedPartials: ["actually"],
      reqGen: 2,
      timerGen: { llm_first_token: 2, llm_budget: 2, ack_end: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.voicedAfterRef({ captureTurnId: 2, voicedAfterMs: 90, at: 3200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.echoSuspect).toBe(false);
    expect(res.state.captureTurnId).toBe(2);
    expect(res.state.captureOrigin).toBe("listening");
    expect(res.state.turnUserText).toBe("check order");
    expect(res.state.bufferedPartials).toEqual([]);
    expect(res.effects).toEqual([
      { type: "send_transcript_partial", turnId: 2, text: "actually" },
      { type: "abort_turn", turnId: 1, reqGen: 3, clearTts: false },
      { type: "cancel_timeout", key: "llm_first_token", gen: 2, turnId: 1 },
      { type: "cancel_timeout", key: "llm_budget", gen: 2, turnId: 1 },
      { type: "cancel_timeout", key: "tool", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "tts_first_audio", gen: 0, turnId: 1 },
      { type: "cancel_timeout", key: "ack_end", gen: 1, turnId: 1 },
      {
        type: "flush_turn_metrics",
        turnId: 1,
        outcome: "aborted",
        interrupted: false,
        excludeFromHistory: true,
      },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it.each<SessionContext>([
    makeContext({ state: "IDLE" }),
    makeContext({ state: "LISTENING", captureTurnId: 2, echoSuspect: false }),
    makeContext({ state: "THINKING", activeTurnId: 1, captureTurnId: 2, echoSuspect: false }),
    makeContext({ state: "SPEAKING", activeTurnId: 1, captureTurnId: 2, echoSuspect: false }),
    makeContext({ state: "ENDED" }),
  ])("#9 VOICED_AFTER_REF ignored in $state (echoSuspect=$echoSuspect)", (ctx) => {
    const res = reduceWithState(
      ctx,
      ev.voicedAfterRef({ captureTurnId: 2, voicedAfterMs: 50, at: 3200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 10: VAD_END
  it("#10 VAD_END LISTENING (echoSuspect=true) discards capture, records mic end, logs echo_discarded, arms silence", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
      echoSuspect: true,
      bufferedPartials: ["echo"],
    });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 2, t0Seq: 12, vadEndMs: 576, voicedAfterMs: 0, at: 3300 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      captureTurnId: null,
      captureOrigin: null,
      speechInProgress: false,
      sttTurnOpen: false,
      echoSuspect: false,
      bufferedPartials: [],
      timerGen: { ...ctx.timerGen, silence: 1 },
    });
    expect(res.effects).toEqual([
      { type: "stt_finalize", turnId: 2 },
      { type: "record_mic_end", turnId: 2, t0Seq: 12 },
      {
        type: "log",
        level: "debug",
        event: "echo_discarded",
        turnId: 2,
        details: { voicedAfterMs: 0 },
      },
      { type: "schedule_timeout", key: "silence", delayMs: 120_000, gen: 1 },
    ]);
  });

  it("#10 VAD_END LISTENING (normal) finalizes STT, records vad_end, schedules stt_final", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      speechInProgress: true,
      sttTurnOpen: true,
    });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 1, t0Seq: 15, vadEndMs: 576, at: 3400 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      speechInProgress: false,
      finalizeAt: 3400,
      timerGen: { ...ctx.timerGen, stt_final: 1 },
    });
    expect(res.effects).toEqual([
      { type: "stt_finalize", turnId: 1 },
      { type: "record_vad_end", turnId: 1, t0Seq: 15, vadEndMs: 576 },
      { type: "schedule_timeout", key: "stt_final", delayMs: 1000, gen: 1, turnId: 1 },
    ]);
  });

  it("#10 VAD_END LISTENING (fallbackPending=true) records vad_end, skips stt_finalize/stt_final, flushes failed and plays fallback", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      nextTurnId: 2,
      speechInProgress: true,
      sttTurnOpen: false,
      fallbackPending: true,
      fallbackDeferredSource: "stage_error",
    });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 1, t0Seq: 15, vadEndMs: 576, at: 3400 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.activeTurnId).toBe(2);
    expect(res.state.activeTurnKind).toBe("clip");
    expect(res.state.fallbackPending).toBe(false);
    expect(res.state.fallbackDeferredSource).toBeNull();
    expect(res.effects).toEqual([
      { type: "record_vad_end", turnId: 1, t0Seq: 15, vadEndMs: 576 },
      { type: "flush_turn_metrics", turnId: 1, outcome: "failed", interrupted: false },
      { type: "store_clip_turn", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_audio_start", turnId: 2, kind: "clip" },
      { type: "send_clip", turnId: 2, clip: "fallback", fallbackCause: "not_heard" },
      { type: "send_agent_audio_end", turnId: 2 },
      { type: "send_state", state: "SPEAKING" },
    ]);
  });

  it("#10 VAD_END LISTENING (fallbackPending=true, echoSuspect=true) checks fallbackPending before echoSuspect (A15)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      nextTurnId: 3,
      speechInProgress: true,
      echoSuspect: true,
      fallbackPending: true,
      fallbackDeferredSource: "stt_drop",
    });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 2, t0Seq: 18, vadEndMs: 400, voicedAfterMs: 10, at: 3450 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.echoSuspect).toBe(false);
    expect(res.state.fallbackPending).toBe(false);
    expect(res.effects.some((e) => e.type === "send_clip" && e.clip === "fallback")).toBe(true);
    expect(res.effects.some((e) => e.type === "log" && e.event === "echo_discarded")).toBe(false);
  });

  it("#10 VAD_END (repeat when !speechInProgress && finalizeAt!==null) LISTENING ignores duplicate and logs debug duplicate_trigger", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      speechInProgress: false,
      finalizeAt: 3400,
      sttTurnOpen: true,
      timerGen: { stt_final: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 1, t0Seq: 15, vadEndMs: 576, at: 3450 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "duplicate_trigger",
        turnId: 1,
        details: { eventType: "VAD_END" },
      },
    ]);
  });

  it("#10 VAD_END THINKING (captureOrigin=playback, echoSuspect=false) records finalizeAt and mic end without stt_final timer", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
    });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 2, t0Seq: 20, vadEndMs: 576, at: 3500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({ ...ctx, speechInProgress: false, finalizeAt: 3500 });
    expect(res.effects).toEqual([
      { type: "stt_finalize", turnId: 2 },
      { type: "record_mic_end", turnId: 2, t0Seq: 20 },
    ]);
  });

  it("#10 VAD_END THINKING (captureOrigin=playback, echoSuspect=true) discards capture, records mic end and logs echo_discarded", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
      echoSuspect: true,
    });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 2, t0Seq: 20, vadEndMs: 576, voicedAfterMs: 10, at: 3500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.captureTurnId).toBeNull();
    expect(res.state.echoSuspect).toBe(false);
    expect(res.effects).toEqual([
      { type: "stt_finalize", turnId: 2 },
      { type: "record_mic_end", turnId: 2, t0Seq: 20 },
      {
        type: "log",
        level: "debug",
        event: "echo_discarded",
        turnId: 2,
        details: { voicedAfterMs: 10 },
      },
    ]);
  });

  it("#10 VAD_END SPEAKING (sttTurnOpen=true) finalizes and records mic end without stt_final timer", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
    });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 2, t0Seq: 22, vadEndMs: 576, at: 3600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({ ...ctx, speechInProgress: false, finalizeAt: 3600 });
    expect(res.effects).toEqual([
      { type: "stt_finalize", turnId: 2 },
      { type: "record_mic_end", turnId: 2, t0Seq: 22 },
    ]);
  });

  it("#10 VAD_END SPEAKING (sttTurnOpen=false) records mic end only and keeps finalizeAt", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: false,
      finalizeAt: 3100,
    });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 2, t0Seq: 24, vadEndMs: 576, at: 3650 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({ ...ctx, speechInProgress: false, finalizeAt: 3100 });
    expect(res.effects).toEqual([{ type: "record_mic_end", turnId: 2, t0Seq: 24 }]);
  });

  it.each<SessionState>(["IDLE", "ENDED"])("#10 VAD_END ignored in %s", (st) => {
    const ctx = makeContext({ state: st });
    const res = reduceWithState(
      ctx,
      ev.vadEnd({ turnId: 1, at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 11: STT_PARTIAL
  it("#11 STT_PARTIAL LISTENING emits transcript_partial when !echoSuspect", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
    });
    const res = reduceWithState(
      ctx,
      ev.sttPartial({ turnId: 1, text: "hel", at: 3700 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({ ...ctx, lastInterimText: "hel" });
    expect(res.effects).toEqual([
      { type: "send_transcript_partial", turnId: 1, text: "hel" },
    ]);
  });

  it.each<SessionContext>([
    makeContext({ state: "LISTENING", captureTurnId: 2, echoSuspect: true }),
    makeContext({ state: "THINKING", activeTurnId: 1, captureTurnId: 2, captureOrigin: "playback" }),
    makeContext({ state: "SPEAKING", activeTurnId: 1, captureTurnId: 2, captureOrigin: "playback" }),
  ])("#11 STT_PARTIAL buffers in $state (echoSuspect=$echoSuspect)", (ctx) => {
    const res = reduceWithState(
      ctx,
      ev.sttPartial({ turnId: 2, text: "wait", at: 3700 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      lastInterimText: "wait",
      bufferedPartials: ["wait"],
    });
    expect(res.effects).toEqual([]);
  });

  it.each<SessionState>(["IDLE", "ENDED"])("#11 STT_PARTIAL ignored in %s", (st) => {
    const ctx = makeContext({ state: st });
    const res = reduceWithState(
      ctx,
      ev.sttPartial({ turnId: 1, text: "hi", at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // Row 12: STT_FINAL empty
  it("#12 STT_FINAL (combined empty) LISTENING cancels stt_final, clears capture, arms silence", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      finalizeAt: 3400,
      speechInProgress: false,
      sttTurnOpen: true,
      lastInterimText: "um",
      timerGen: { stt_final: 1, silence: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.sttFinal({ turnId: 1, text: "   ", at: 3800 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      captureTurnId: null,
      captureOrigin: null,
      finalizeAt: null,
      lastInterimText: "",
      sttTurnOpen: false,
      timerGen: { ...ctx.timerGen, silence: 2 },
    });
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "stt_final", gen: 1, turnId: 1 },
      { type: "schedule_timeout", key: "silence", delayMs: 120_000, gen: 2 },
    ]);
  });

  it.each<SessionState>(["THINKING", "SPEAKING"])(
    "#12 STT_FINAL (playback whitespace) %s clears capture without touching turnUserText (G2)",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: 1,
        activeTurnKind: "reply",
        turnUserText: "active user text",
        captureTurnId: 2,
        captureOrigin: "playback",
        sttTurnOpen: true,
        lastInterimText: "noise",
      });
      const res = reduceWithState(
        ctx,
        ev.sttFinal({ turnId: 2, text: "  ", at: 3800 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toEqual({
        ...ctx,
        captureTurnId: null,
        captureOrigin: null,
        finalizeAt: null,
        heldFinalText: "",
        lastInterimText: "",
        bufferedPartials: [],
        sttTurnOpen: false,
      });
      expect(res.effects).toEqual([]);
    },
  );

  // Row 13: STT_FINAL non-empty
  it("#13 STT_FINAL (combined non-empty) LISTENING -> THINKING starts turn and merges carried turnUserText", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      finalizeAt: 3400,
      speechInProgress: false,
      sttTurnOpen: true,
      turnUserText: "check order",
      reqGen: 2,
      timerGen: { stt_final: 1, llm_first_token: 1, llm_budget: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.sttFinal({ turnId: 2, text: "1042", at: 3900 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toEqual({
      ...ctx,
      state: "THINKING",
      activeTurnId: 2,
      activeTurnKind: "reply",
      captureTurnId: null,
      captureOrigin: null,
      finalizeAt: null,
      turnUserText: "check order 1042",
      sttTurnOpen: false,
      reqGen: 3,
      llmFirstTokenLive: true,
      llmPhaseStartedAt: 3900,
      timerGen: { ...ctx.timerGen, llm_first_token: 2, llm_budget: 2 },
    });
    expect(res.effects).toEqual([
      { type: "cancel_timeout", key: "stt_final", gen: 1, turnId: 2 },
      { type: "send_transcript_final", turnId: 2, text: "check order 1042" },
      { type: "upsert_user_turn", turnId: 2, text: "check order 1042" },
      { type: "create_turn_abort", turnId: 2, reqGen: 3 },
      { type: "start_llm", turnId: 2, reqGen: 3, modelIndex: 0 },
      {
        type: "schedule_timeout",
        key: "llm_first_token",
        delayMs: 2000,
        gen: 2,
        turnId: 2,
      },
      {
        type: "schedule_timeout",
        key: "llm_budget",
        delayMs: 3500,
        gen: 2,
        turnId: 2,
      },
      { type: "send_state", state: "THINKING" },
    ]);
  });

  it.each<SessionState>(["THINKING", "SPEAKING"])(
    "#13 STT_FINAL (playback non-empty) %s holds text in heldFinalText without combining turnUserText (G2)",
    (st) => {
      const ctx = makeContext({
        state: st,
        activeTurnId: 1,
        activeTurnKind: "reply",
        turnUserText: "old active text",
        captureTurnId: 2,
        captureOrigin: "playback",
        finalizeAt: 3500,
        sttTurnOpen: true,
      });
      const res = reduceWithState(
        ctx,
        ev.sttFinal({ turnId: 2, text: "stop please", at: 3900 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toEqual({
        ...ctx,
        heldFinalText: "stop please",
        sttTurnOpen: false,
      });
      expect(res.effects).toEqual([]);
    },
  );

  it.each<boolean>([false, true])(
    "#12/#13 STT_FINAL (fromFinalize=%s) LISTENING with fallbackPending=true ignores text and logs fallback_pending_stt_final",
    (fromFinalize) => {
      const ctx = makeContext({
        state: "LISTENING",
        captureTurnId: 2,
        captureOrigin: "listening",
        speechInProgress: true,
        fallbackPending: true,
        fallbackDeferredSource: "stage_error",
      });
      const res = reduceWithState(
        ctx,
        ev.sttFinal({ turnId: 2, text: "hello", fromFinalize, at: 3900 }),
        DEFAULT_SESSION_CONFIG,
      );
      expect(res.state).toBe(ctx);
      expect(res.effects).toEqual([
        {
          type: "log",
          level: "debug",
          event: "fallback_pending_stt_final",
          turnId: 2,
          details: { fromFinalize },
        },
      ]);
    },
  );

  it.each<SessionState>(["IDLE", "ENDED"])("#12/#13 STT_FINAL ignored in %s", (st) => {
    const ctx = makeContext({ state: st });
    const res = reduceWithState(
      ctx,
      ev.sttFinal({ turnId: 1, text: "hi", at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  // G7 / R1 segment finals & finalize_during_speech
  it("#13 STT_FINAL (fromFinalize=false) LISTENING accumulates captureFinalText and emits transcript_partial without starting turn", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      turnUserText: "prefix",
      speechInProgress: true,
      sttTurnOpen: true,
    });
    const r1 = reduceWithState(
      ctx,
      ev.sttFinal({ turnId: 2, text: "check", fromFinalize: false, at: 4000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r1.state.state).toBe("LISTENING");
    expect(r1.state.activeTurnId).toBeNull();
    expect(r1.state.captureFinalText).toBe("check");
    expect(r1.effects).toEqual([
      { type: "send_transcript_partial", turnId: 2, text: "check" },
    ]);

    const r2 = reduceWithState(
      r1.state,
      ev.sttFinal({ turnId: 2, text: "order", fromFinalize: false, at: 4100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r2.state.state).toBe("LISTENING");
    expect(r2.state.captureFinalText).toBe("check order");
    expect(r2.effects).toEqual([
      { type: "send_transcript_partial", turnId: 2, text: "check order" },
    ]);

    const r3 = reduceWithState(
      r2.state,
      ev.vadEnd({ turnId: 2, at: 4200 }),
      DEFAULT_SESSION_CONFIG,
    );
    const r4 = reduceWithState(
      r3.state,
      ev.sttFinal({ turnId: 2, text: "1042", fromFinalize: true, at: 4300 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r4.state.state).toBe("THINKING");
    expect(r4.state.turnUserText).toBe("prefix check order 1042");
    expect(r4.state.captureFinalText).toBe("");
    expect(r4.effects.filter((e) => e.type === "send_transcript_final")).toEqual([
      { type: "send_transcript_final", turnId: 2, text: "prefix check order 1042" },
    ]);
  });

  it("#13 STT_FINAL (fromFinalize=false) LISTENING (echoSuspect=true) accumulates captureFinalText and buffers in bufferedPartials", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "playback",
      echoSuspect: true,
      speechInProgress: true,
      sttTurnOpen: true,
    });
    const res = reduceWithState(
      ctx,
      ev.sttFinal({ turnId: 2, text: "hold on", fromFinalize: false, at: 4000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.captureFinalText).toBe("hold on");
    expect(res.state.bufferedPartials).toEqual(["hold on"]);
    expect(res.effects).toEqual([]);
  });

  it("#13 STT_FINAL (fromFinalize=true, speechInProgress=true) LISTENING applies segment-final rule with 1 debug log and no turn start", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      speechInProgress: true,
      sttTurnOpen: true,
    });
    const res = reduceWithState(
      ctx,
      ev.sttFinal({ turnId: 2, text: "early finalize", fromFinalize: true, at: 4000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("LISTENING");
    expect(res.state.activeTurnId).toBeNull();
    expect(res.state.captureFinalText).toBe("early finalize");
    expect(res.effects).toEqual([
      { type: "log", level: "debug", event: "finalize_during_speech", turnId: 2 },
      { type: "send_transcript_partial", turnId: 2, text: "early finalize" },
    ]);
  });

  it("#13 STT_FINAL (fromFinalize=false) THINKING (playback) accumulates captureFinalText and buffers without setting heldFinalText", () => {
    const ctx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
    });
    const res = reduceWithState(
      ctx,
      ev.sttFinal({ turnId: 2, text: "wait", fromFinalize: false, at: 4000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("THINKING");
    expect(res.state.captureFinalText).toBe("wait");
    expect(res.state.heldFinalText).toBe("");
    expect(res.state.bufferedPartials).toEqual(["wait"]);
    expect(res.effects).toEqual([]);
  });

  it("#13 STT_FINAL (fromFinalize=false) SPEAKING accumulates captureFinalText and buffers without setting heldFinalText", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
    });
    const r1 = reduceWithState(
      ctx,
      ev.sttFinal({ turnId: 2, text: "actually", fromFinalize: false, at: 4000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r1.state.state).toBe("SPEAKING");
    expect(r1.state.captureFinalText).toBe("actually");
    expect(r1.state.heldFinalText).toBe("");
    expect(r1.state.bufferedPartials).toEqual(["actually"]);
    expect(r1.effects).toEqual([]);

    const r2 = reduceWithState(
      r1.state,
      ev.vadEnd({ turnId: 2, at: 4100 }),
      DEFAULT_SESSION_CONFIG,
    );
    const r3 = reduceWithState(
      r2.state,
      ev.sttFinal({ turnId: 2, text: "stop", fromFinalize: true, at: 4200 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r3.state.heldFinalText).toBe("actually stop");
    expect(r3.state.captureFinalText).toBe("");
  });
});
