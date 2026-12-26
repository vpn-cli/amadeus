import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import { fallbackCauseForStage } from "./reducer-helpers.js";
import type {
  FallbackCause,
  PipelineStage,
  ReduceResult,
  SessionContext,
} from "./types.js";

/**
 * Finds the 2 fallback clip effects of a result (store_clip_turn and
 * send_clip) and expects the given cause on both. The field clip stays
 * "fallback" for each cause.
 */
function expectFallbackCause(res: ReduceResult, cause: FallbackCause): void {
  const store = res.effects.filter((e) => e.type === "store_clip_turn");
  const send = res.effects.filter((e) => e.type === "send_clip");
  expect(store).toHaveLength(1);
  expect(send).toHaveLength(1);
  expect(store[0]).toMatchObject({
    type: "store_clip_turn",
    clip: "fallback",
    fallbackCause: cause,
  });
  expect(send[0]).toMatchObject({
    type: "send_clip",
    clip: "fallback",
    fallbackCause: cause,
  });
}

/** The start state of row #29 and #30: an LLM request of turn 1 in THINKING. */
function thinkingLlmContext(): SessionContext {
  return makeContext({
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
}

describe("fallback cause by the stage of the error", () => {
  it("fallbackCauseForStage gives agent_error for llm, tool and tts, and not_heard for each other stage", () => {
    const expected: ReadonlyArray<readonly [PipelineStage, FallbackCause]> = [
      ["llm", "agent_error"],
      ["tool", "agent_error"],
      ["tts", "agent_error"],
      ["stt", "not_heard"],
      ["vad", "not_heard"],
      ["protocol", "not_heard"],
      ["ws", "not_heard"],
      ["session", "not_heard"],
    ];
    for (const [stage, cause] of expected) {
      expect(fallbackCauseForStage(stage)).toBe(cause);
    }
  });

  it("TIMEOUT(stt_final) with no text gives not_heard", () => {
    // Start state of row #28 (no interim text and no carried text).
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
    expectFallbackCause(res, "not_heard");
  });

  it("VAD_END with fallbackPending gives not_heard", () => {
    // Start state of row #10 (fallbackPending=true).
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
    expectFallbackCause(res, "not_heard");
  });

  it("STAGE_ERROR of stt in LISTENING gives not_heard", () => {
    // Start state of row #37 (speechInProgress=false, sttTurnOpen=true).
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
    expectFallbackCause(res, "not_heard");
  });

  it("STT_DROP in LISTENING gives not_heard", () => {
    // Start state of row #39 (!speechInProgress, sttTurnOpen=true).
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
    expectFallbackCause(res, "not_heard");
  });

  it("LLM_DONE with no speakable text gives agent_error", () => {
    // Start state of row #22.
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
    expectFallbackCause(res, "agent_error");
  });

  it("TIMEOUT(llm_first_token) and TIMEOUT(llm_budget) give agent_error", () => {
    // Start state of row #29 (exhausted chain).
    const firstToken = reduceWithState(
      thinkingLlmContext(),
      ev.timeout({ key: "llm_first_token", turnId: 1, gen: 3, at: 5000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(firstToken.state.state).toBe("SPEAKING");
    expectFallbackCause(firstToken, "agent_error");

    // Start state of row #30.
    const budgetCtx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 2,
      timerGen: { llm_first_token: 2, llm_budget: 1 },
    });
    const budget = reduceWithState(
      budgetCtx,
      ev.timeout({ key: "llm_budget", turnId: 1, gen: 1, at: 5500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(budget.state.state).toBe("SPEAKING");
    expectFallbackCause(budget, "agent_error");
  });

  it("TIMEOUT(tts_first_audio) and TIMEOUT(tts_stall) give agent_error", () => {
    // Start state of row #32.
    const firstAudioCtx = makeContext({
      state: "THINKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      timerGen: { tts_first_audio: 1 },
    });
    const firstAudio = reduceWithState(
      firstAudioCtx,
      ev.timeout({ key: "tts_first_audio", turnId: 1, gen: 1, at: 6500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(firstAudio.state.state).toBe("SPEAKING");
    expectFallbackCause(firstAudio, "agent_error");

    // Start state of row #33.
    const stallCtx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 2,
      reqGen: 1,
      replyAudioMsTotal: 1000,
      timerGen: { tts_stall: 2 },
    });
    const stall = reduceWithState(
      stallCtx,
      ev.timeout({ key: "tts_stall", turnId: 1, gen: 2, at: 7000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(stall.state.state).toBe("SPEAKING");
    expectFallbackCause(stall, "agent_error");
  });

  it("STAGE_ERROR of llm and of tts in THINKING and in SPEAKING gives agent_error", () => {
    // THINKING, LLM request open (row #37, the fallback after the chain).
    const llmThinking = reduceWithState(
      thinkingLlmContext(),
      ev.stageError({ stage: "llm", code: "llm_error", recoverable: true, turnId: 1, reqGen: 3, at: 400 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(llmThinking.state.state).toBe("SPEAKING");
    expectFallbackCause(llmThinking, "agent_error");

    // THINKING, tool call open.
    const toolThinking = reduceWithState(
      makeContext({
        state: "THINKING",
        activeTurnId: 1,
        activeTurnKind: "reply",
        nextTurnId: 2,
        reqGen: 1,
        pendingToolCallIds: ["c1"],
        timerGen: { tool: 1, llm_budget: 1 },
      }),
      ev.stageError({ stage: "tool", code: "tool_error", recoverable: true, turnId: 1, reqGen: 1, at: 450 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(toolThinking.state.state).toBe("SPEAKING");
    expectFallbackCause(toolThinking, "agent_error");

    // THINKING, TTS of the reply open (first flush sent).
    const ttsThinking = reduceWithState(
      makeContext({
        state: "THINKING",
        activeTurnId: 1,
        activeTurnKind: "reply",
        nextTurnId: 2,
        reqGen: 1,
        ttsFirstFlushAt: 900,
        timerGen: { tts_first_audio: 1 },
      }),
      ev.stageError({ stage: "tts", code: "tts_ws_error", recoverable: true, turnId: 1, reqGen: 1, at: 500 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(ttsThinking.state.state).toBe("SPEAKING");
    expectFallbackCause(ttsThinking, "agent_error");

    // SPEAKING reply (row #37, tts open).
    const ttsSpeaking = reduceWithState(
      makeContext({
        state: "SPEAKING",
        activeTurnId: 1,
        activeTurnKind: "reply",
        nextTurnId: 2,
        reqGen: 1,
        timerGen: { tts_stall: 1 },
      }),
      ev.stageError({ stage: "tts", code: "tts_drop", recoverable: true, turnId: 1, reqGen: 1, at: 600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(ttsSpeaking.state.state).toBe("SPEAKING");
    expect(ttsSpeaking.state.activeTurnId).toBe(2);
    expectFallbackCause(ttsSpeaking, "agent_error");
  });

  it("TTS_DROP in THINKING and in SPEAKING gives agent_error", () => {
    // Start states of row #40.
    const thinking = reduceWithState(
      makeContext({
        state: "THINKING",
        activeTurnId: 1,
        activeTurnKind: "reply",
        nextTurnId: 2,
        reqGen: 1,
        timerGen: { llm_first_token: 1, llm_budget: 1 },
      }),
      ev.ttsDrop({ at: 900 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(thinking.state.state).toBe("SPEAKING");
    expectFallbackCause(thinking, "agent_error");

    const speaking = reduceWithState(
      makeContext({
        state: "SPEAKING",
        activeTurnId: 1,
        activeTurnKind: "reply",
        nextTurnId: 2,
        reqGen: 1,
        timerGen: { tts_stall: 1 },
      }),
      ev.ttsDrop({ at: 900 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(speaking.state.activeTurnId).toBe(2);
    expectFallbackCause(speaking, "agent_error");
  });

  it("the goodbye clip has no fallbackCause", () => {
    // Start state of row #35 (TIMEOUT(silence) plays the goodbye clip).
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
    const clipEffects = res.effects.filter(
      (e) => e.type === "store_clip_turn" || e.type === "send_clip",
    );
    expect(clipEffects).toEqual([
      { type: "store_clip_turn", turnId: 1, clip: "goodbye" },
      { type: "send_clip", turnId: 1, clip: "goodbye" },
    ]);
    for (const e of clipEffects) {
      expect("fallbackCause" in e).toBe(false);
    }
  });
});
