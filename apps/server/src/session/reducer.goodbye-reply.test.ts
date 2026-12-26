// Locked test of the verifier (run 20261227-0135-promptfix, subtask S2). Do not change it.
// A goodbye-only turn gets the goodbye clip and no LLM request. The call does not end.
import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduce } from "./reducer.js";
import type { Effect, ReduceResult, SessionContext } from "./types.js";

const FORBIDDEN_TYPES = ["start_llm", "create_turn_abort", "persist_session_end", "send_call_ended", "close_ws"];
const FORBIDDEN_TIMEOUTS = ["llm_first_token", "llm_budget", "goodbye_close"];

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

function expectGoodbyeState(state: SessionContext, clipTurnId: number): void {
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
  });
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
    expectGoodbyeState(res.state, 3);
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
    expectGoodbyeState(res.state, 3);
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
    expectGoodbyeState(res.state, 3);
    expect(res.state.reqGen).toBe(ctx.reqGen);
  });

  it("PLAYBACK_DONE of the goodbye reply clip goes back to LISTENING and does not end the call", () => {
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
    const reply = reduce(ctx, ev.sttFinal({ turnId: 2, text: "Bye.", fromFinalize: true, at: 3900 }), DEFAULT_SESSION_CONFIG);
    const done = reduce(reply.state, ev.playbackDone({ turnId: 3, playedMs: 777, at: 5000 }), DEFAULT_SESSION_CONFIG);
    expect(done.state.state).toBe("LISTENING");
    for (const effect of done.effects) {
      expect(["send_call_ended", "close_ws", "persist_session_end"]).not.toContain(effect.type);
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
