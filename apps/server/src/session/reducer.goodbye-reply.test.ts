// Locked test of the verifier (run 20261227-0135-promptfix, subtask S2).
// Changed for rule G32 (Vipin approved "fix both" on 2026-12-27): the call ends after a grace that follows the clip.
// A goodbye-only turn gets the goodbye clip and no LLM request. The clip is a normal clip turn that the user can interrupt.
// Changed for round 8 of G32: only the row 13 STT_FINAL path of a listening capture sets closeAfterPlayback.
// The goodbye clip of row 27 (a held final) and of row 28 (a timeout) does not end the call.
import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduce } from "./reducer.js";
import type { Effect, ReduceResult, SessionContext } from "./types.js";

const FORBIDDEN_TYPES = ["start_llm", "create_turn_abort", "persist_session_end", "send_call_ended", "close_ws"];
const FORBIDDEN_TIMEOUTS = ["llm_first_token", "llm_budget", "goodbye_close", "close_grace"];

function goodbyeEffects(turnId: number, clipTurnId: number, text: string): Effect[] {
  return [
    { type: "send_transcript_final", turnId, text },
    { type: "upsert_user_turn", turnId, text },
    { type: "log", level: "info", event: "goodbye_reply", turnId },
    { type: "flush_turn_metrics", turnId, outcome: "ok", interrupted: false },
    { type: "store_clip_turn", turnId: clipTurnId, clip: "goodbye" },
    { type: "send_audio_start", turnId: clipTurnId, kind: "clip" },
    { type: "send_clip", turnId: clipTurnId, clip: "goodbye" },
    { type: "send_agent_audio_end", turnId: clipTurnId },
  ] as Effect[];
}

/** The 8 effects are the last effects of the result, in this order. */
function expectGoodbyeReply(res: ReduceResult, turnId: number, clipTurnId: number, text: string): void {
  const expected = goodbyeEffects(turnId, clipTurnId, text);
  expect(res.effects.length).toBeGreaterThanOrEqual(expected.length);
  expect(res.effects.slice(res.effects.length - expected.length)).toEqual(expected);
  for (const effect of res.effects) {
    expect(FORBIDDEN_TYPES).not.toContain(effect.type);
    if (effect.type === "schedule_timeout") {
      expect(FORBIDDEN_TIMEOUTS).not.toContain(effect.key);
    }
  }
}

function expectGoodbyeState(state: SessionContext, clipTurnId: number, closeAfterPlayback: boolean): void {
  expect(state).toMatchObject({
    state: "SPEAKING",
    activeTurnId: clipTurnId,
    activeTurnKind: "clip",
    nextTurnId: clipTurnId + 1,
    captureTurnId: null,
    captureOrigin: null,
    finalizeAt: null,
    turnUserText: "",
    captureFinalText: "",
    heldFinalText: "",
    lastInterimText: "",
    bufferedPartials: [],
    sttTurnOpen: false,
    echoSuspect: false,
    fallbackPending: false,
    fallbackDeferredSource: null,
    goodbyeTurnId: null,
    goodbyeEndReason: null,
    closeAfterPlayback,
    closeRequested: false,
    closeGracePending: false,
  });
  expect(state.timerGen.goodbye_close).toBe(0);
  expect(state.timerGen.close_grace).toBe(0);
}

describe("goodbye reply in the reducer (G30)", () => {
  it("#13 STT_FINAL (fromFinalize) with 'Bye.' in LISTENING plays the goodbye clip with no LLM request", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      nextTurnId: 3,
      finalizeAt: 3400,
      speechInProgress: false,
      sttTurnOpen: true,
      reqGen: 2,
      timerGen: { stt_final: 1 },
    });
    const res = reduce(ctx, ev.sttFinal({ turnId: 2, text: "Bye.", fromFinalize: true, at: 3900 }), DEFAULT_SESSION_CONFIG);
    expectGoodbyeReply(res, 2, 3, "Bye.");
    expectGoodbyeState(res.state, 3, true);
    expect(res.state.reqGen).toBe(ctx.reqGen);
  });

  it("#27 INTERRUPT in SPEAKING with the held text 'Goodbye.' plays the goodbye clip with no LLM request", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 1,
      activeTurnKind: "reply",
      nextTurnId: 3,
      reqGen: 2,
      sentences: [{ idx: 0, text: "Your order 1042 has shipped." }],
      sentence1AudioMs: 1200,
      replyAudioMsTotal: 1800,
      captureTurnId: 2,
      captureOrigin: "playback",
      speechInProgress: false,
      finalizeAt: 3900,
      heldFinalText: "Goodbye.",
      timerGen: { tts_stall: 1 },
    });
    const res = reduce(
      ctx,
      ev.interrupt({ turnId: 1, playedMs: 1500 + DEFAULT_SESSION_CONFIG.clips.ack.bytes / 48, at: 4000 }),
      DEFAULT_SESSION_CONFIG,
    );
    expectGoodbyeReply(res, 2, 3, "Goodbye.");
    expectGoodbyeState(res.state, 3, false);
  });

  it("#28 TIMEOUT(stt_final) with the capture text 'Thanks, bye!' plays the goodbye clip with no LLM request", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      nextTurnId: 3,
      finalizeAt: 3400,
      speechInProgress: false,
      sttTurnOpen: true,
      captureFinalText: "Thanks, bye!",
      reqGen: 2,
      timerGen: { stt_final: 1 },
    });
    const res = reduce(ctx, ev.timeout({ key: "stt_final", gen: 1, turnId: 2, at: 4400 }), DEFAULT_SESSION_CONFIG);
    expectGoodbyeReply(res, 2, 3, "Thanks, bye!");
    expectGoodbyeState(res.state, 3, false);
    expect(res.state.reqGen).toBe(ctx.reqGen);
  });

  it("PLAYBACK_DONE of the goodbye reply clip goes back to LISTENING and starts close_grace (G32)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      nextTurnId: 3,
      finalizeAt: 3400,
      speechInProgress: false,
      sttTurnOpen: true,
      reqGen: 2,
      timerGen: { stt_final: 1, max_call: 1 },
    });
    const reply = reduce(ctx, ev.sttFinal({ turnId: 2, text: "Bye.", fromFinalize: true, at: 3900 }), DEFAULT_SESSION_CONFIG);
    const done = reduce(reply.state, ev.playbackDone({ turnId: 3, playedMs: 777, at: 5000 }), DEFAULT_SESSION_CONFIG);
    expect(done.state).toMatchObject({
      state: "LISTENING",
      activeTurnId: null,
      closeAfterPlayback: false,
      closeRequested: true,
      closeGracePending: true,
      goodbyeTurnId: null,
      goodbyeEndReason: null,
    });
    expect(done.effects).toEqual([
      { type: "log", level: "info", event: "close_requested", turnId: 3 },
      { type: "schedule_timeout", key: "silence", delayMs: DEFAULT_SESSION_CONFIG.silenceMs, gen: 1 },
      { type: "log", level: "info", event: "close_grace_started" },
      { type: "schedule_timeout", key: "close_grace", delayMs: DEFAULT_SESSION_CONFIG.closeGraceMs, gen: 1 },
    ]);
  });

  it("TIMEOUT(close_grace) after the goodbye reply clip ends the call with user_end_call (G32)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      nextTurnId: 3,
      finalizeAt: 3400,
      speechInProgress: false,
      sttTurnOpen: true,
      reqGen: 2,
      timerGen: { stt_final: 1, max_call: 1 },
    });
    const reply = reduce(ctx, ev.sttFinal({ turnId: 2, text: "Bye.", fromFinalize: true, at: 3900 }), DEFAULT_SESSION_CONFIG);
    const done = reduce(reply.state, ev.playbackDone({ turnId: 3, playedMs: 777, at: 5000 }), DEFAULT_SESSION_CONFIG);
    const closed = reduce(done.state, ev.timeout({ key: "close_grace", gen: 1, at: 6500 }), DEFAULT_SESSION_CONFIG);
    expect(closed.state.state).toBe("ENDED");
    expect(closed.state.closeRequested).toBe(false);
    expect(closed.state.closeGracePending).toBe(false);
    expect(closed.effects).toEqual([
      { type: "log", level: "info", event: "closing_turn_end" },
      { type: "cancel_timeout", key: "silence", gen: 1 },
      { type: "cancel_timeout", key: "max_call", gen: 1 },
      { type: "persist_session_end", reason: "user_end_call", at: 6500 },
      { type: "close_providers" },
      { type: "send_call_ended", reason: "user_end_call" },
      { type: "close_ws", code: 1000 },
    ]);
  });

  it("INTERRUPT of the goodbye reply clip goes back to LISTENING and starts no close_grace (G32)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      nextTurnId: 3,
      finalizeAt: 3400,
      speechInProgress: false,
      sttTurnOpen: true,
      reqGen: 2,
      timerGen: { stt_final: 1, max_call: 1 },
    });
    const reply = reduce(ctx, ev.sttFinal({ turnId: 2, text: "Bye.", fromFinalize: true, at: 3900 }), DEFAULT_SESSION_CONFIG);
    const cut = reduce(reply.state, ev.interrupt({ turnId: 3, playedMs: 200, at: 4200 }), DEFAULT_SESSION_CONFIG);
    expect(cut.state).toMatchObject({
      state: "LISTENING",
      closeAfterPlayback: false,
      closeRequested: false,
      closeGracePending: false,
    });
    for (const effect of cut.effects) {
      expect(FORBIDDEN_TYPES).not.toContain(effect.type);
      if (effect.type === "schedule_timeout") {
        expect(FORBIDDEN_TIMEOUTS).not.toContain(effect.key);
      }
    }
  });

  it("a goodbye with a question still starts an LLM request (control)", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      nextTurnId: 3,
      finalizeAt: 3400,
      speechInProgress: false,
      sttTurnOpen: true,
      reqGen: 2,
      timerGen: { stt_final: 1 },
    });
    const res = reduce(
      ctx,
      ev.sttFinal({ turnId: 2, text: "Bye for now, but where is order 1089?", fromFinalize: true, at: 3900 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.effects.some((e) => e.type === "start_llm")).toBe(true);
    expect(res.state.state).toBe("THINKING");
  });
});
