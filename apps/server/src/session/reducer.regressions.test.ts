import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { createInitialContext, DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import { isListeningIdle } from "./reducer-helpers.js";
import type {
  Effect,
  ReducerEvent,
  SessionContext,
  TimeoutKey,
} from "./types.js";

interface LiveTimer {
  readonly gen: number;
  readonly turnId?: number;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function getEffectTurnIds(eff: Effect): readonly number[] {
  switch (eff.type) {
    case "send_transcript_partial":
    case "send_transcript_final":
    case "send_agent_text":
    case "send_tool_status":
    case "send_audio_start":
    case "send_clip":
    case "speak_ack_text":
    case "send_agent_audio_end":
    case "send_turn_metrics":
    case "create_turn_abort":
    case "abort_turn":
    case "burst_stt_preroll":
    case "stt_finalize":
    case "set_echo_reference":
    case "start_llm":
    case "stream_llm_tokens":
    case "flush_chunker":
    case "run_tools":
    case "fail_pending_tools":
    case "record_vad_end":
    case "record_mic_end":
    case "upsert_user_turn":
    case "commit_agent_turn":
    case "store_clip_turn":
    case "enqueue_tool_call":
    case "flush_turn_metrics":
      return [eff.turnId];
    case "schedule_timeout":
    case "cancel_timeout":
    case "log":
      return eff.turnId !== undefined ? [eff.turnId] : [];
    case "persist_error":
      return eff.turnId !== null ? [eff.turnId] : [];
    default:
      return [];
  }
}

function runSequenceWithInvariants(
  makeEvents: (
    state: SessionContext,
    liveTimers: ReadonlyMap<TimeoutKey, LiveTimer>,
  ) => ReducerEvent | null,
  maxSteps = 20,
): {
  readonly state: SessionContext;
  readonly liveTimers: Map<TimeoutKey, LiveTimer>;
  readonly states: readonly SessionContext[];
} {
  let state = createInitialContext("sess-reg", DEFAULT_SESSION_CONFIG);
  let lastAllocatedCaptureTurnId = 0;
  const seenLlmPairs = new Set<string>();
  const seenToolPairs = new Set<string>();
  const seenAbortPairs = new Set<string>();
  const liveTimers = new Map<TimeoutKey, LiveTimer>();
  const history: SessionContext[] = [state];

  for (let i = 0; i < maxSteps; i += 1) {
    const event = makeEvents(state, liveTimers);
    if (event === null) {
      break;
    }

    const prevState = state;
    const snapshot = structuredClone(prevState);
    const frozenState = deepFreeze(structuredClone(prevState));
    const frozenEvent = deepFreeze(structuredClone(event));

    const res1 = reduceWithState(
      frozenState,
      frozenEvent,
      DEFAULT_SESSION_CONFIG,
    );
    const res2 = reduceWithState(
      frozenState,
      frozenEvent,
      DEFAULT_SESSION_CONFIG,
    );

    // #5 Determinism & #6 No mutation
    expect(res2).toEqual(res1);
    expect(frozenState).toEqual(snapshot);

    // #7 ENDED absorbing
    if (prevState.state === "ENDED") {
      expect(res1.state).toBe(frozenState);
      expect(res1.effects).toEqual([]);
      state = res1.state;
      history.push(state);
      continue;
    }

    // #1 captureTurnId allocations strictly increase
    if (
      res1.state.nextTurnId > prevState.nextTurnId &&
      res1.state.captureTurnId !== null &&
      res1.state.captureTurnId !== prevState.captureTurnId
    ) {
      expect(res1.state.captureTurnId).toBeGreaterThan(
        lastAllocatedCaptureTurnId,
      );
      lastAllocatedCaptureTurnId = res1.state.captureTurnId;
    }

    // #2 (turnId, reqGen) request pair never repeats
    for (const eff of res1.effects) {
      if (eff.type === "start_llm") {
        const key = `${eff.turnId}:${eff.reqGen}`;
        expect(seenLlmPairs.has(key)).toBe(false);
        seenLlmPairs.add(key);
      } else if (eff.type === "run_tools") {
        const key = `${eff.turnId}:${eff.reqGen}`;
        expect(seenToolPairs.has(key)).toBe(false);
        seenToolPairs.add(key);
      } else if (eff.type === "create_turn_abort") {
        const key = `${eff.turnId}:${eff.reqGen}`;
        expect(seenAbortPairs.has(key)).toBe(false);
        seenAbortPairs.add(key);
      }
    }

    // #3 No effect references id >= nextTurnId
    for (const eff of res1.effects) {
      for (const tid of getEffectTurnIds(eff)) {
        expect(tid).toBeGreaterThanOrEqual(1);
        expect(tid).toBeLessThan(res1.state.nextTurnId);
      }
    }

    // #4 Stale event check
    const isStaleLog =
      res1.effects.length === 1 &&
      res1.effects[0]?.type === "log" &&
      res1.effects[0].event === "stale_event";
    if (isStaleLog) {
      expect(res1.state).toEqual(prevState);
    }

    // #8 At most one current-generation timer per key
    if (
      event.type === "TIMEOUT" &&
      !isStaleLog &&
      liveTimers.get(event.key)?.gen === event.gen
    ) {
      liveTimers.delete(event.key);
    }
    for (const eff of res1.effects) {
      if (eff.type === "cancel_timeout") {
        liveTimers.delete(eff.key);
      } else if (eff.type === "schedule_timeout") {
        expect(liveTimers.has(eff.key)).toBe(false);
        expect(eff.gen).toBe(res1.state.timerGen[eff.key]);
        liveTimers.set(eff.key, {
          gen: eff.gen,
          ...(eff.turnId !== undefined ? { turnId: eff.turnId } : {}),
        });
      }
    }
    for (const [k, v] of liveTimers.entries()) {
      expect(v.gen).toBe(res1.state.timerGen[k]);
    }

    // #9 Live silence timer exists iff state !== ENDED && isListeningIdle(state)
    const shouldHaveSilence =
      res1.state.state !== "ENDED" && isListeningIdle(res1.state);
    if (shouldHaveSilence) {
      expect(liveTimers.get("silence")?.gen).toBe(res1.state.timerGen.silence);
    } else {
      expect(liveTimers.has("silence")).toBe(false);
    }

    // #10 After each transition into THINKING from a different state, speechInProgress is false
    if (prevState.state !== "THINKING" && res1.state.state === "THINKING") {
      expect(res1.state.speechInProgress).toBe(false);
    }

    // #13 In LISTENING, the fallback clip never starts while speechInProgress is true
    if (
      prevState.state === "LISTENING" &&
      prevState.speechInProgress &&
      event.type !== "VAD_END"
    ) {
      expect(
        res1.effects.some((e) => e.type === "send_clip" && e.clip === "fallback"),
      ).toBe(false);
    }

    // #14 fallbackPending is true only in LISTENING
    if (res1.state.fallbackPending) {
      expect(res1.state.state).toBe("LISTENING");
    }

    // #15 In THINKING, speechInProgress implies captureOrigin === "playback"
    if (res1.state.state === "THINKING" && res1.state.speechInProgress) {
      expect(res1.state.captureOrigin).toBe("playback");
    }

    state = res1.state;
    history.push(state);
  }

  return { state, liveTimers, states: history };
}

describe("session reducer — regressions (G7–G9)", () => {
  it("R5.1 replays the original shrunk sequence while holding Invariants #1–#10 at every step", () => {
    let step = 0;
    const result = runSequenceWithInvariants((s) => {
      step += 1;
      switch (step) {
        case 1:
          return ev.sessionStart({ at: 1000 });
        case 2:
          return ev.prewarmDone(1100);
        case 3:
          return ev.vadSpeechConfirm({ at: 1200 });
        case 4:
          // Original step 2: STT_FINAL before VAD_END
          return ev.sttFinal({
            turnId: s.captureTurnId!,
            text: "check order 1042",
            fromFinalize: false,
            at: 1300,
          });
        case 5:
          // Original step 3: LLM_TOOL_CALL (would be stale in LISTENING under R1)
          return ev.llmToolCall({
            turnId: s.activeTurnId ?? 1,
            reqGen: s.reqGen,
            calls: [{ callId: "c1", name: "get_order_status" }],
            at: 1400,
          });
        case 6:
          // Original step 4: INTERRUPT
          return ev.interrupt({
            turnId: s.activeTurnId ?? 1,
            playedMs: 0,
            at: 1500,
          });
        case 7:
          // Original step 5: recoverable STAGE_ERROR in LISTENING (deferred until VAD_END under G11)
          return ev.stageError({
            stage: "stt",
            code: "stt_error",
            recoverable: true,
            ...(s.captureTurnId !== null ? { turnId: s.captureTurnId } : {}),
            at: 1600,
          });
        case 8:
          // VAD_END releases the deferred fallback clip
          return ev.vadEnd({
            turnId: s.captureTurnId!,
            at: 1650,
          });
        case 9:
          // Original step 6: PLAYBACK_DONE
          return ev.playbackDone({
            turnId: s.activeTurnId!,
            playedMs: 1000,
            wsRttMs: 20,
            at: 1700,
          });
        default:
          return null;
      }
    });

    expect(result.states[7]!.fallbackPending).toBe(true);
    expect(result.state.state).toBe("LISTENING");
    expect(isListeningIdle(result.state)).toBe(true);
    expect(result.liveTimers.has("silence")).toBe(true);
  });

  it("R5.2 segment final during speech keeps state LISTENING and starts no turn", () => {
    let step = 0;
    const result = runSequenceWithInvariants((s) => {
      step += 1;
      switch (step) {
        case 1:
          return ev.sessionStart({ at: 1000 });
        case 2:
          return ev.prewarmDone(1100);
        case 3:
          return ev.vadSpeechConfirm({ at: 1200 });
        case 4:
          return ev.sttFinal({
            turnId: s.captureTurnId!,
            text: "check my",
            fromFinalize: false,
            at: 1300,
          });
        default:
          return null;
      }
    });

    expect(result.state.state).toBe("LISTENING");
    expect(result.state.activeTurnId).toBeNull();
    expect(result.state.speechInProgress).toBe(true);
    expect(result.state.captureFinalText).toBe("check my");
    expect(result.liveTimers.has("silence")).toBe(false);
  });

  it("R5.3 INTERRUPT in THINKING with speechInProgress=true leaves no live silence timer (ack -> VAD_SPEECH_CONFIRM -> INTERRUPT)", () => {
    let step = 0;
    const result = runSequenceWithInvariants((s) => {
      step += 1;
      switch (step) {
        case 1:
          return ev.sessionStart({ at: 1000 });
        case 2:
          return ev.prewarmDone(1100);
        case 3:
          return ev.vadSpeechConfirm({ at: 1200 });
        case 4:
          return ev.vadEnd({ turnId: s.captureTurnId!, at: 1300 });
        case 5:
          return ev.sttFinal({
            turnId: s.captureTurnId!,
            text: "check order 1042",
            fromFinalize: true,
            at: 1400,
          });
        case 6:
          return ev.llmToolCall({
            turnId: s.activeTurnId!,
            reqGen: s.reqGen,
            calls: [{ callId: "c1", name: "get_order_status" }],
            at: 1500,
          });
        case 7:
          return ev.vadSpeechConfirm({ at: 1600 });
        case 8:
          return ev.interrupt({
            turnId: s.activeTurnId!,
            playedMs: 250,
            at: 1700,
          });
        case 9:
          // Recoverable STAGE_ERROR in LISTENING (deferred until VAD_END under G11)
          return ev.stageError({
            stage: "stt",
            code: "stt_error",
            recoverable: true,
            ...(s.captureTurnId !== null ? { turnId: s.captureTurnId } : {}),
            at: 1800,
          });
        case 10:
          return ev.vadEnd({
            turnId: s.captureTurnId!,
            at: 1850,
          });
        case 11:
          return ev.playbackDone({
            turnId: s.activeTurnId!,
            playedMs: 900,
            wsRttMs: 20,
            at: 1900,
          });
        default:
          return null;
      }
    });

    // After step 8 (INTERRUPT in THINKING with speechInProgress=true): LISTENING with capture open, no silence timer
    const afterInterrupt = result.states[8]!;
    expect(afterInterrupt.state).toBe("LISTENING");
    expect(afterInterrupt.speechInProgress).toBe(true);
    expect(afterInterrupt.captureTurnId).toBe(2);
    expect(isListeningIdle(afterInterrupt)).toBe(false);
    expect(result.states[9]!.fallbackPending).toBe(true);

    // After step 11 (PLAYBACK_DONE): LISTENING idle with silence timer armed
    expect(result.state.state).toBe("LISTENING");
    expect(isListeningIdle(result.state)).toBe(true);
    expect(result.liveTimers.has("silence")).toBe(true);
  });

  it("G15 STAGE_ERROR(llm) carrying playback captureTurnId (activeTurnId + 1) is stale and does not retry", () => {
    let step = 0;
    const result = runSequenceWithInvariants((s) => {
      step += 1;
      switch (step) {
        case 1:
          return ev.sessionStart({ at: 1000 });
        case 2:
          return ev.prewarmDone(1000);
        case 3:
          return ev.vadSpeechConfirm({ at: 1000 });
        case 4:
          return ev.vadEnd({ turnId: s.captureTurnId!, at: 1000 });
        case 5:
          return ev.sttFinal({
            turnId: s.captureTurnId!,
            text: "check order 1042",
            fromFinalize: true,
            at: 1000,
          });
        case 6:
          return ev.llmToolCall({
            turnId: s.activeTurnId!,
            reqGen: s.reqGen,
            calls: [{ callId: "c-1", name: "get_order_status" }],
            at: 1000,
          });
        case 7:
          // Opens playback captureTurnId = 2 while activeTurnId = 1 and ackPlaying = true
          return ev.vadSpeechConfirm({ at: 1000 });
        case 8:
          return ev.toolResult({
            turnId: s.activeTurnId!,
            reqGen: s.reqGen,
            callId: "c-1",
            name: "get_order_status",
            ok: false,
            durationMs: 4,
            at: 1000,
          });
        case 9:
          // Shrunk failure: STAGE_ERROR(stage="llm") with turnId = activeTurnId + 1 = captureTurnId (2)
          return ev.stageError({
            stage: "llm",
            code: "llm_tool_use_failed",
            recoverable: true,
            preFirstToken: false,
            turnId: s.activeTurnId! + 1,
            reqGen: s.reqGen,
            at: 1000,
          });
        default:
          return null;
      }
    });

    const beforeStageError = result.states[8]!;
    const afterStageError = result.states[9]!;
    expect(beforeStageError.activeTurnId).toBe(1);
    expect(beforeStageError.captureTurnId).toBe(2);
    expect(afterStageError).toEqual(beforeStageError);
    expect(afterStageError.reqGen).toBe(2);
    expect(afterStageError.toolUseRetried).toBe(false);
  });

  it("during goodbye, TIMEOUT(silence) with an old gen leaves state unchanged and writes stale_event", () => {
    let step = 0;
    const result = runSequenceWithInvariants((s) => {
      step += 1;
      switch (step) {
        case 1:
          return ev.sessionStart({ at: 1000 });
        case 2:
          return ev.prewarmDone(1100);
        case 3:
          return ev.vadSpeechConfirm({ at: 1200 });
        case 4:
          return ev.vadEnd({ turnId: s.captureTurnId!, at: 1300 });
        case 5:
          return ev.sttFinal({
            turnId: s.captureTurnId!,
            text: "   ",
            fromFinalize: true,
            at: 1400,
          });
        case 6:
          return ev.timeout({
            key: "max_call",
            gen: s.timerGen.max_call,
            at: 1500,
          });
        default:
          return null;
      }
    });

    expect(result.state.state).toBe("SPEAKING");
    expect(result.state.goodbyeTurnId).not.toBeNull();
    expect(result.state.timerGen.silence).toBe(2);

    const res = reduceWithState(
      result.state,
      ev.timeout({ key: "silence", gen: 1, at: 1600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state).toBe(result.state);
    expect(res.effects).toEqual([
      {
        type: "log",
        level: "debug",
        event: "stale_event",
        details: { eventType: "TIMEOUT" },
      },
    ]);
  });
});

describe("G24 bad pre-tool ack at the G16 ack choice", () => {
  const thinking = (): SessionContext =>
    makeContext({
      state: "THINKING",
      activeTurnId: 3,
      activeTurnKind: "reply",
      reqGen: 4,
      timerGen: { llm_first_token: 1, llm_budget: 1 },
    });

  it("drops a bad pre-tool text, plays the clip ack, and logs pretool_ack_dropped", () => {
    const badText =
      "I can't answer that without checking the order again, so let me pull up...";
    const r = reduceWithState(
      thinking(),
      ev.llmToolCall({
        turnId: 3,
        reqGen: 4,
        calls: [{ callId: "c1", name: "get_order_status" }],
        preToolText: badText,
        at: 1000,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r.state.ackSource).toBe("clip");
    expect(r.state.modelAckText).toBeNull();
    expect(r.state.ackSentForTurn).toBe(true);
    expect(r.state.ackPlaying).toBe(true);
    expect(r.effects).toContainEqual({ type: "send_clip", turnId: 3, clip: "ack" });
    expect(r.effects).toContainEqual({ type: "send_audio_start", turnId: 3, kind: "ack" });
    expect(r.effects.some((e) => e.type === "speak_ack_text")).toBe(false);
    expect(r.effects.some((e) => e.type === "send_agent_text")).toBe(false);
    expect(r.effects).toContainEqual({
      type: "log",
      level: "info",
      event: "pretool_ack_dropped",
      turnId: 3,
      details: { reqGen: 4, text: badText },
    });
  });

  it("keeps a good pre-tool text as the model ack with no pretool_ack_dropped log", () => {
    const r = reduceWithState(
      thinking(),
      ev.llmToolCall({
        turnId: 3,
        reqGen: 4,
        calls: [{ callId: "c1", name: "get_order_status" }],
        preToolText: "Let me check that.",
        at: 1000,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(r.state.ackSource).toBe("model");
    expect(r.state.modelAckText).toBe("Let me check that.");
    expect(r.effects).toContainEqual({
      type: "speak_ack_text",
      turnId: 3,
      reqGen: 4,
      text: "Let me check that.",
    });
    expect(r.effects).toContainEqual({
      type: "send_agent_text",
      turnId: 3,
      idx: 0,
      text: "Let me check that.",
    });
    expect(r.effects.some((e) => e.type === "send_clip")).toBe(false);
    expect(
      r.effects.some((e) => e.type === "log" && e.event === "pretool_ack_dropped"),
    ).toBe(false);
  });
});
