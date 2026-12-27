// Rule G32 (amends G28 and G30): after a goodbye of the user and a goodbye of the agent, the call ends
// after a grace of config.goodbyeCloseGraceMs (TIMEOUT(close_grace)), unless the user speaks.
// Table tests of the pure reducer. No adapter, no timer and no API key.
import { describe, expect, it } from "vitest";
import { createEventFactory, makeContext } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import type { Effect, ReduceResult, ReducerEvent, SessionContext } from "./types.js";

const CONFIG = DEFAULT_SESSION_CONFIG;
const CAPTURE_TURN_ID = 2;
const CLOSE_TYPES = ["persist_session_end", "send_call_ended", "close_ws", "close_providers"];

/** LISTENING with a final capture (turn 2) that the next STT_FINAL promotes. */
function listeningCapture(): SessionContext {
  return makeContext({
    state: "LISTENING",
    captureTurnId: CAPTURE_TURN_ID,
    captureOrigin: "listening",
    nextTurnId: 3,
    finalizeAt: 3400,
    speechInProgress: false,
    sttTurnOpen: true,
    reqGen: 2,
    timerGen: { stt_final: 1, max_call: 1 },
  });
}

interface Step {
  readonly state: SessionContext;
  readonly result: ReduceResult;
}

function apply(state: SessionContext, event: ReducerEvent): Step {
  const result = reduceWithState(state, event, CONFIG);
  return { state: result.state, result };
}

/** The effects of the end of the call from LISTENING with no capture (max_call gen 1). */
function graceEndEffects(silenceGen: number, at: number): Effect[] {
  return [
    { type: "log", level: "info", event: "closing_turn_end" },
    { type: "cancel_timeout", key: "silence", gen: silenceGen },
    { type: "cancel_timeout", key: "max_call", gen: 1 },
    { type: "persist_session_end", reason: "user_end_call", at },
    { type: "close_providers" },
    { type: "send_state", state: "ENDED" },
    { type: "send_call_ended", reason: "user_end_call" },
    { type: "close_ws", code: 1000 },
  ];
}

function expectNoClose(result: ReduceResult): void {
  for (const effect of result.effects) {
    expect(CLOSE_TYPES).not.toContain(effect.type);
  }
}

function graceSchedules(result: ReduceResult): Effect[] {
  return result.effects.filter((e) => e.type === "schedule_timeout" && e.key === "close_grace");
}

/** Checks that close_grace started at PLAYBACK_DONE, then fires it and checks the end of the call. */
function expectGraceThenEnd(afterPlayback: Step, ev: ReturnType<typeof createEventFactory>): Step {
  expect(afterPlayback.state.state).toBe("LISTENING");
  expect(afterPlayback.state.closeGracePending).toBe(true);
  const gen = afterPlayback.state.timerGen.close_grace;
  expect(graceSchedules(afterPlayback.result)).toEqual([
    { type: "schedule_timeout", key: "close_grace", delayMs: CONFIG.goodbyeCloseGraceMs, gen },
  ]);
  expectNoClose(afterPlayback.result);

  const at = ev.at(CONFIG.goodbyeCloseGraceMs);
  const fired = apply(afterPlayback.state, ev.timeout({ key: "close_grace", gen, at }));
  expect(fired.state.state).toBe("ENDED");
  expect(fired.state.closeGracePending).toBe(false);
  expect(fired.result.effects).toEqual(graceEndEffects(afterPlayback.state.timerGen.silence, at));
  return fired;
}

type ToolUse = "none" | "tool_ran" | "tool_after_reply_text";
type ReplyEnd = "playback_done" | "interrupt";
type PlaybackSpeech = "none" | "speech_in_progress" | "held_final";

interface ReplyRow {
  readonly name: string;
  readonly user: string;
  readonly reply: string;
  readonly tool: ToolUse;
  readonly end: ReplyEnd;
  /** User speech from the server VAD in the playback, with no INTERRUPT of the client. */
  readonly playbackSpeech: PlaybackSpeech;
  /** closeAfterPlayback after STT_FINAL (endsWithGoodbye of the user text). */
  readonly endsWithGoodbye: boolean;
  readonly grace: boolean;
}

/** Runs one reply turn from STT_FINAL to PLAYBACK_DONE or INTERRUPT. */
function runReplyTurn(r: ReplyRow): {
  readonly afterFinal: SessionContext;
  readonly last: Step;
  readonly ev: ReturnType<typeof createEventFactory>;
} {
  const ev = createEventFactory(3900, 10);
  let step = apply(listeningCapture(), ev.sttFinal({ turnId: CAPTURE_TURN_ID, text: r.user, fromFinalize: true }));
  const afterFinal = step.state;
  const turnId = CAPTURE_TURN_ID;

  if (r.tool === "tool_ran") {
    step = apply(step.state, ev.llmToolCall({
      turnId,
      reqGen: step.state.reqGen,
      calls: [{ callId: "call-1089", name: "get_order_status" }],
      preToolText: "",
    }));
    step = apply(step.state, ev.toolResult({ turnId, reqGen: step.state.reqGen, callId: "call-1089", name: "get_order_status" }));
  }

  step = apply(step.state, ev.llmFirstToken({ turnId, reqGen: step.state.reqGen }));
  step = apply(step.state, ev.agentSentence({ turnId, reqGen: step.state.reqGen, idx: 0, text: r.reply }));
  step = apply(step.state, ev.ttsFirstFlush({ turnId, reqGen: step.state.reqGen }));
  if (r.tool === "tool_after_reply_text") {
    step = apply(step.state, ev.llmToolCall({
      turnId,
      reqGen: step.state.reqGen,
      calls: [{ callId: "call-late", name: "get_order_status" }],
      preToolText: "",
    }));
  }
  step = apply(step.state, ev.llmDone({ turnId, reqGen: step.state.reqGen, speakableChars: r.reply.length }));
  step = apply(step.state, ev.firstAudio({ turnId, reqGen: step.state.reqGen }));
  expect(step.state.state).toBe("SPEAKING");
  step = apply(step.state, ev.ttsDone({ turnId, reqGen: step.state.reqGen, totalBytes: 48_000 }));
  if (r.playbackSpeech !== "none") {
    step = apply(step.state, ev.vadSpeechConfirm());
    expect(step.state.captureOrigin).toBe("playback");
    if (r.playbackSpeech === "held_final") {
      const captureTurnId = step.state.captureTurnId!;
      step = apply(step.state, ev.vadEnd({ turnId: captureTurnId }));
      step = apply(step.state, ev.sttFinal({ turnId: captureTurnId, text: "Wait, one more thing.", fromFinalize: true }));
      expect(step.state.heldFinalText).toBe("Wait, one more thing.");
      expect(step.state.speechInProgress).toBe(false);
    }
  }

  const endEvent: ReducerEvent =
    r.end === "playback_done"
      ? ev.playbackDone({ turnId, playedMs: 1000, wsRttMs: 20, at: ev.at(500) })
      : ev.interrupt({ turnId, playedMs: 400, at: ev.at(500) });
  return { afterFinal, last: apply(step.state, endEvent), ev };
}

function row(
  name: string,
  user: string,
  reply: string,
  endsWithGoodbye: boolean,
  grace: boolean,
  extra: Partial<Pick<ReplyRow, "tool" | "end" | "playbackSpeech">> = {},
): ReplyRow {
  return {
    name,
    user,
    reply,
    tool: extra.tool ?? "none",
    end: extra.end ?? "playback_done",
    playbackSpeech: extra.playbackSpeech ?? "none",
    endsWithGoodbye,
    grace,
  };
}

const REPLY_ROWS: readonly ReplyRow[] = [
  row("text ends with bye, reply with no question mark", "Okay. Bye bye. Bye.", "Bye!", true, true),
  row("text ends with that's all, reply with no question mark", "Thanks. That's all.", "You are welcome. Have a great day.", true, true),
  row("text ends with have a nice day", "Have a nice day", "You too. Goodbye.", true, true),
  row("reply with a question mark", "Okay, take care.", "You too. Is there anything else?", true, false),
  row("reply interrupted by the user", "Okay. Bye bye. Bye.", "Bye! Thanks for calling.", true, false, { end: "interrupt" }),
  row("tool call in the turn", "Perfect, thanks for checking order 1089. Bye!", "Order 1089 is on its way. Goodbye!", true, false, {
    tool: "tool_ran",
  }),
  row("tool call after the reply text", "Great, thanks. That's all, bye!", "Goodbye!", true, false, { tool: "tool_after_reply_text" }),
  row("user speech in the playback with no INTERRUPT (F2)", "Okay. Bye bye. Bye.", "Bye!", true, false, {
    playbackSpeech: "speech_in_progress",
  }),
  row("held final of the user in the playback with no INTERRUPT (F2)", "Okay. Bye bye. Bye.", "Bye!", true, false, {
    playbackSpeech: "held_final",
  }),
  row("closing phrase not at the end: that's all fine (F1)", "Okay, that's all fine. Tell me about your return policy", "Returns are free for 30 days.", false, false),
  row("closing phrase not at the end: take care of (F1)", "please take care of my refund", "Your refund is on its way.", false, false),
  row("closing phrase not at the end: see you (F1)", "I see you shipped it", "Yes, it shipped yesterday.", false, false),
  row("no closing phrase (control)", "What time is it?", "It is 3:45 PM right now.", false, false),
  row("goodbye with a question (control)", "Bye for now, but where is my order?", "I can check that. What is the order number.", false, false),
];

describe("G32: a turn that ends with a goodbye (G28) starts close_grace after the agent reply", () => {
  it.each(REPLY_ROWS)("$name -> grace $grace", (r) => {
    const { afterFinal, last, ev } = runReplyTurn(r);
    expect(afterFinal.state).toBe("THINKING");
    expect(afterFinal.closeAfterPlayback).toBe(r.endsWithGoodbye);
    expect(last.state.state).toBe("LISTENING");
    expect(last.state.closeAfterPlayback).toBe(false);
    expect(last.state.goodbyeTurnId).toBeNull();
    expectNoClose(last.result);

    if (r.grace) {
      expectGraceThenEnd(last, ev);
    } else {
      expect(last.state.closeGracePending).toBe(false);
      expect(graceSchedules(last.result)).toEqual([]);
    }
  });

  it("PLAYBACK_DONE of the reply commits the turn and sends turn_metrics before close_grace starts", () => {
    const { last } = runReplyTurn(REPLY_ROWS[0]!);
    expect(last.result.effects).toEqual([
      { type: "cancel_timeout", key: "tts_stall", gen: 1, turnId: CAPTURE_TURN_ID },
      {
        type: "commit_agent_turn",
        turnId: CAPTURE_TURN_ID,
        text: "Bye!",
        ackText: "",
        replyText: "Bye!",
        playedMs: 1000,
        interrupted: false,
        heardEstimated: false,
      },
      { type: "flush_turn_metrics", turnId: CAPTURE_TURN_ID, outcome: "ok", interrupted: false },
      { type: "send_turn_metrics", turnId: CAPTURE_TURN_ID, outcome: "ok", interrupted: false },
      { type: "log", level: "info", event: "close_grace_started", turnId: CAPTURE_TURN_ID },
      { type: "schedule_timeout", key: "close_grace", delayMs: 1000, gen: 1 },
      { type: "schedule_timeout", key: "silence", delayMs: CONFIG.silenceMs, gen: 1 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("user speech in the playback keeps the call open and logs close_grace_skipped (F2)", () => {
    const { last } = runReplyTurn(REPLY_ROWS.find((r) => r.playbackSpeech === "speech_in_progress")!);
    expect(last.result.effects).toContainEqual({
      type: "log",
      level: "info",
      event: "close_grace_skipped",
      turnId: CAPTURE_TURN_ID,
      details: { captureTurnId: 3 },
    });
    expect(last.state).toMatchObject({ state: "LISTENING", captureTurnId: 3, echoSuspect: true, closeGracePending: false });
  });
});

describe("G32: events in close_grace", () => {
  function graceState(): { readonly step: Step; readonly ev: ReturnType<typeof createEventFactory> } {
    const { last, ev } = runReplyTurn(REPLY_ROWS[0]!);
    expect(last.state.closeGracePending).toBe(true);
    return { step: last, ev };
  }

  it("VAD_SPEECH_CONFIRM cancels close_grace; the late TIMEOUT(close_grace) is stale and the call goes on", () => {
    const { step, ev } = graceState();
    const gen = step.state.timerGen.close_grace;
    const speech = apply(step.state, ev.vadSpeechConfirm());
    expect(speech.state).toMatchObject({ state: "LISTENING", captureTurnId: 3, speechInProgress: true, closeGracePending: false });
    expect(speech.result.effects).toContainEqual({ type: "cancel_timeout", key: "close_grace", gen });
    expect(speech.result.effects).toContainEqual({ type: "log", level: "info", event: "close_grace_cancelled", turnId: 3 });
    expectNoClose(speech.result);

    const late = apply(speech.state, ev.timeout({ key: "close_grace", gen }));
    expect(late.state).toBe(speech.state);
    expect(late.result.effects).toEqual([
      { type: "log", level: "debug", event: "stale_event", details: { eventType: "TIMEOUT" } },
    ]);
  });

  it("TIMEOUT(close_grace) with an old gen is stale", () => {
    const { step, ev } = graceState();
    const old = apply(step.state, ev.timeout({ key: "close_grace", gen: step.state.timerGen.close_grace - 1 }));
    expect(old.state).toBe(step.state);
    expectNoClose(old.result);
  });

  it("END_CALL in close_grace ends the call and cancels close_grace once", () => {
    const { step, ev } = graceState();
    const at = ev.at(200);
    const end = apply(step.state, ev.endCall(at));
    expect(end.state.state).toBe("ENDED");
    expect(end.state.closeGracePending).toBe(false);
    expect(end.result.effects).toEqual([
      { type: "cancel_timeout", key: "silence", gen: step.state.timerGen.silence },
      { type: "cancel_timeout", key: "max_call", gen: 1 },
      { type: "cancel_timeout", key: "close_grace", gen: step.state.timerGen.close_grace },
      { type: "persist_session_end", reason: "user_end_call", at },
      { type: "close_providers" },
      { type: "send_state", state: "ENDED" },
      { type: "send_call_ended", reason: "user_end_call" },
      { type: "close_ws", code: 1000 },
    ]);
  });

  it("an echo-suspect capture at PLAYBACK_DONE does not stop close_grace", () => {
    // In a real call, FIRST_AUDIO clears echoSuspect (G1). This start state is built by hand.
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 2,
      activeTurnKind: "reply",
      nextTurnId: 4,
      reqGen: 3,
      sentences: [{ idx: 0, text: "Bye!" }],
      replyAudioMsTotal: 500,
      closeAfterPlayback: true,
      captureTurnId: 3,
      captureOrigin: "playback",
      speechInProgress: true,
      sttTurnOpen: true,
      echoSuspect: true,
      timerGen: { tts_stall: 1, max_call: 1 },
    });
    const ev = createEventFactory(5000, 10);
    const done = apply(ctx, ev.playbackDone({ turnId: 2, playedMs: 500, wsRttMs: 20, at: 5000 }));
    expect(done.state).toMatchObject({ state: "LISTENING", captureTurnId: 3, echoSuspect: true, closeGracePending: true });
    expect(done.result.effects).toContainEqual({ type: "set_echo_reference", turnId: 3, refAt: 4990 });
    expect(graceSchedules(done.result)).toEqual([
      { type: "schedule_timeout", key: "close_grace", delayMs: CONFIG.goodbyeCloseGraceMs, gen: 1 },
    ]);
  });

  it("TIMEOUT(close_grace) with an echo-suspect capture cancels stt_final and flushes the capture as aborted (F4)", () => {
    // The grace state with an echo capture and a merged prefix text is built by hand.
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 5,
      captureOrigin: "playback",
      nextTurnId: 6,
      echoSuspect: true,
      speechInProgress: false,
      sttTurnOpen: true,
      finalizeAt: 9000,
      turnUserText: "bye",
      closeGracePending: true,
      timerGen: { close_grace: 1, stt_final: 2, max_call: 1 },
    });
    const fired = apply(ctx, { type: "TIMEOUT", key: "close_grace", gen: 1, at: 9500 });
    expect(fired.state.state).toBe("ENDED");
    expect(fired.state).toMatchObject({ captureTurnId: null, closeGracePending: false });
    expect(fired.result.effects).toEqual([
      { type: "log", level: "info", event: "closing_turn_end" },
      { type: "cancel_timeout", key: "stt_final", gen: 2, turnId: 5 },
      { type: "flush_turn_metrics", turnId: 5, outcome: "aborted", interrupted: false },
      { type: "cancel_timeout", key: "max_call", gen: 1 },
      { type: "persist_session_end", reason: "user_end_call", at: 9500 },
      { type: "close_providers" },
      { type: "send_state", state: "ENDED" },
      { type: "send_call_ended", reason: "user_end_call" },
      { type: "close_ws", code: 1000 },
    ]);
  });
});

type ClipEnd = "played" | "interrupted" | "speech_in_clip" | "speech_in_grace";

interface ClipRow {
  readonly user: string;
  readonly end: ClipEnd;
  readonly ended: boolean;
}

const CLIP_ROWS: readonly ClipRow[] = [
  { user: "Bye.", end: "played", ended: true },
  { user: "Okay, bye.", end: "interrupted", ended: false },
  { user: "Thank you, goodbye!", end: "speech_in_clip", ended: false },
  { user: "Bye bye.", end: "speech_in_grace", ended: false },
];

describe("G32: a goodbye-only turn (G30) starts close_grace after the goodbye clip", () => {
  it.each(CLIP_ROWS)("'$user', $end -> ended $ended", (r) => {
    const ev = createEventFactory(3900, 10);
    let step = apply(listeningCapture(), ev.sttFinal({ turnId: CAPTURE_TURN_ID, text: r.user, fromFinalize: true }));
    const clipTurnId = step.state.activeTurnId!;
    expect(step.state).toMatchObject({
      state: "SPEAKING",
      activeTurnKind: "clip",
      goodbyeTurnId: null,
      goodbyeEndReason: null,
      closeAfterPlayback: true,
    });
    expect(step.result.effects.some((e) => e.type === "start_llm" || e.type === "schedule_timeout")).toBe(false);

    if (r.end === "interrupted") {
      step = apply(step.state, ev.interrupt({ turnId: clipTurnId, playedMs: 200 }));
      expect(step.state).toMatchObject({ state: "LISTENING", activeTurnId: null, closeAfterPlayback: false, closeGracePending: false });
      expect(graceSchedules(step.result)).toEqual([]);
      expectNoClose(step.result);
      return;
    }
    if (r.end === "speech_in_clip") {
      step = apply(step.state, ev.vadSpeechConfirm());
      expect(step.state).toMatchObject({ state: "SPEAKING", captureOrigin: "playback", speechInProgress: true });
    }

    const done = apply(step.state, ev.playbackDone({ turnId: clipTurnId, playedMs: 777, wsRttMs: 20, at: ev.at(800) }));
    expect(done.state.state).toBe("LISTENING");
    expectNoClose(done.result);

    if (r.end === "speech_in_clip") {
      expect(done.state.closeGracePending).toBe(false);
      expect(graceSchedules(done.result)).toEqual([]);
      expect(done.result.effects).toContainEqual({
        type: "log",
        level: "info",
        event: "close_grace_skipped",
        turnId: clipTurnId,
        details: { captureTurnId: done.state.captureTurnId },
      });
      return;
    }
    if (r.end === "speech_in_grace") {
      expect(done.state.closeGracePending).toBe(true);
      const speech = apply(done.state, ev.vadSpeechConfirm());
      expect(speech.state).toMatchObject({ state: "LISTENING", speechInProgress: true, closeGracePending: false });
      expect(speech.result.effects).toContainEqual({
        type: "cancel_timeout",
        key: "close_grace",
        gen: done.state.timerGen.close_grace,
      });
      expectNoClose(speech.result);
      return;
    }
    expectGraceThenEnd(done, ev);
  });
});
