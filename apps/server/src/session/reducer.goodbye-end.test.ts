// Rule G32 (amends G28 and G30): after a goodbye of the user and a goodbye of the agent, the call ends
// after a grace of config.closeGraceMs (TIMEOUT(close_grace)), unless a new user turn starts.
// Round 8 (whitelist): only a turn that the row 13 STT_FINAL path of a listening capture started can
// end the call.
// Table tests of the pure reducer. No adapter, no timer and no API key.
import { describe, expect, it } from "vitest";
import { createEventFactory, makeContext } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import type { Effect, ReduceResult, ReducerEvent, SessionContext } from "./types.js";

const CONFIG = DEFAULT_SESSION_CONFIG;
const CAPTURE_TURN_ID = 2;
const CLOSE_TYPES = ["persist_session_end", "send_call_ended", "close_ws", "close_providers"];
/** The measured onset-to-confirm time of the server VAD (docs/DESIGN.md, audio rules). */
const ONSET_CONFIRM_MS = 256;

type Events = ReturnType<typeof createEventFactory>;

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

function graceCancels(result: ReduceResult): Effect[] {
  return result.effects.filter((e) => e.type === "cancel_timeout" && e.key === "close_grace");
}

/** close_grace is live in LISTENING, and the step scheduled it with the current gen. */
function expectGraceStarted(step: Step): void {
  expect(step.state.state).toBe("LISTENING");
  expect(step.state).toMatchObject({ closeRequested: true, closeGracePending: true });
  expect(graceSchedules(step.result)).toEqual([
    { type: "schedule_timeout", key: "close_grace", delayMs: CONFIG.closeGraceMs, gen: step.state.timerGen.close_grace },
  ]);
  expect(step.result.effects).toContainEqual({ type: "log", level: "info", event: "close_grace_started" });
  expectNoClose(step.result);
}

/** Fires close_grace from LISTENING with no capture and checks the end of the call. */
function fireGrace(from: SessionContext, ev: Events): Step {
  expect(from).toMatchObject({ state: "LISTENING", captureTurnId: null, closeGracePending: true });
  const at = ev.at(CONFIG.closeGraceMs);
  const fired = apply(from, ev.timeout({ key: "close_grace", gen: from.timerGen.close_grace, at }));
  expect(fired.state.state).toBe("ENDED");
  expect(fired.state).toMatchObject({ closeRequested: false, closeGracePending: false });
  expect(fired.result.effects).toEqual(graceEndEffects(from.timerGen.silence, at));
  return fired;
}

/** An echo-suspect playback capture ends with echo_discarded; close_grace keeps its gen. */
function discardEcho(from: SessionContext, ev: Events): Step {
  expect(from).toMatchObject({ captureOrigin: "playback", echoSuspect: true, closeGracePending: true });
  const end = apply(from, ev.vadEnd({ turnId: from.captureTurnId! }));
  expect(end.result.effects).toContainEqual(
    expect.objectContaining({ type: "log", event: "echo_discarded", turnId: from.captureTurnId }),
  );
  expect(end.state).toMatchObject({ captureTurnId: null, closeGracePending: true });
  expect(end.state.timerGen.close_grace).toBe(from.timerGen.close_grace);
  expect(graceSchedules(end.result)).toEqual([]);
  expect(graceCancels(end.result)).toEqual([]);
  return end;
}

/** No close request after PLAYBACK_DONE: no grace, no close and the silence timer runs when the state is idle. */
function expectKeptOpen(step: Step): void {
  expect(step.state).toMatchObject({ state: "LISTENING", closeRequested: false, closeGracePending: false });
  expect(step.result.effects).not.toContainEqual(expect.objectContaining({ event: "close_requested" }));
  expect(graceSchedules(step.result)).toEqual([]);
  expectNoClose(step.result);
}

function expectSilenceScheduled(step: Step): void {
  expect(step.state.captureTurnId).toBeNull();
  expect(step.result.effects).toContainEqual({
    type: "schedule_timeout",
    key: "silence",
    delayMs: CONFIG.silenceMs,
    gen: step.state.timerGen.silence,
  });
}

/** Plays a reply of a THINKING turn to its PLAYBACK_DONE, with no speech in the playback. */
function playReply(from: SessionContext, ev: Events, text: string): Step {
  const turnId = from.activeTurnId!;
  const reqGen = from.reqGen;
  expect(from.state).toBe("THINKING");
  let s = apply(from, ev.llmFirstToken({ turnId, reqGen }));
  s = apply(s.state, ev.agentSentence({ turnId, reqGen, idx: 0, text }));
  s = apply(s.state, ev.ttsFirstFlush({ turnId, reqGen }));
  s = apply(s.state, ev.llmDone({ turnId, reqGen, speakableChars: text.length }));
  s = apply(s.state, ev.firstAudio({ turnId, reqGen }));
  s = apply(s.state, ev.ttsDone({ turnId, reqGen, totalBytes: 48_000 }));
  expect(s.state.state).toBe("SPEAKING");
  return apply(s.state, ev.playbackDone({ turnId, playedMs: 1000 }));
}

type ToolUse = "none" | "tool_ran" | "tool_after_reply_text";
type ReplyEnd = "playback_done" | "interrupt";
type PlaybackSpeech = "none" | "echo_tail" | "pending_final" | "held_final" | "held_final_then_speech";

interface ReplyRow {
  readonly name: string;
  readonly user: string;
  readonly reply: string;
  readonly tool: ToolUse;
  readonly end: ReplyEnd;
  /** Speech from the server VAD in the playback, with no INTERRUPT of the client. */
  readonly playbackSpeech: PlaybackSpeech;
  /** The text of the held final in the playback (default "Bye."). */
  readonly heldText: string;
  /** closeAfterPlayback after STT_FINAL (endsWithGoodbye of the user text). */
  readonly endsWithGoodbye: boolean;
  readonly grace: boolean;
}

/** Runs one reply turn from STT_FINAL to PLAYBACK_DONE or INTERRUPT. */
function runReplyTurn(r: ReplyRow): {
  readonly afterFinal: SessionContext;
  readonly last: Step;
  readonly ev: Events;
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
    if (r.playbackSpeech === "held_final" || r.playbackSpeech === "held_final_then_speech") {
      const captureTurnId = step.state.captureTurnId!;
      step = apply(step.state, ev.vadEnd({ turnId: captureTurnId }));
      step = apply(step.state, ev.sttFinal({ turnId: captureTurnId, text: r.heldText, fromFinalize: true }));
      expect(step.state.heldFinalText).toBe(r.heldText);
      expect(step.state.speechInProgress).toBe(false);
      if (r.playbackSpeech === "held_final_then_speech") {
        step = apply(step.state, ev.vadSpeechConfirm());
        expect(step.state).toMatchObject({ captureTurnId, heldFinalText: r.heldText, speechInProgress: true });
      }
    }
    if (r.playbackSpeech === "pending_final") {
      // VAD_END in SPEAKING sends stt_finalize; the final has not come at PLAYBACK_DONE.
      step = apply(step.state, ev.vadEnd({ turnId: step.state.captureTurnId! }));
      expect(step.state).toMatchObject({ speechInProgress: false, sttTurnOpen: true, heldFinalText: "" });
      expect(step.state.finalizeAt).not.toBeNull();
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
  extra: Partial<Pick<ReplyRow, "tool" | "end" | "playbackSpeech" | "heldText">> = {},
): ReplyRow {
  return {
    name,
    user,
    reply,
    tool: extra.tool ?? "none",
    end: extra.end ?? "playback_done",
    playbackSpeech: extra.playbackSpeech ?? "none",
    heldText: extra.heldText ?? "Bye.",
    endsWithGoodbye,
    grace,
  };
}

const REPLY_ROWS: readonly ReplyRow[] = [
  row("text ends with bye, reply with no question mark", "Okay. Bye bye. Bye.", "Bye!", true, true),
  row("text ends with that's all, reply with no question mark", "Thanks. That's all.", "You are welcome. Have a great day.", true, true),
  row("text ends with have a nice day", "Have a nice day", "You too. Goodbye.", true, true),
  row("courtesy tail after the phrase (G3)", "That's all, thanks", "You are welcome. Goodbye.", true, true),
  row("courtesy tail later (G3)", "See you later", "See you. Goodbye.", true, true),
  row("thanks, that's all, bye from an STT final (round 8 positive)", "Thanks, that's all, bye", "You are welcome. Goodbye.", true, true),
  row("echo tail of the goodbye in the playback is no clear proof (G1, P1)", "Okay. Bye bye. Bye.", "Bye!", true, false, {
    playbackSpeech: "echo_tail",
  }),
  row("final still pending at PLAYBACK_DONE is no clear proof (P1)", "Okay. Bye bye. Bye.", "Bye!", true, false, {
    playbackSpeech: "pending_final",
  }),
  row("held goodbye, then more speech: the close request stays (P1)", "Okay. Bye bye. Bye.", "Bye!", true, true, {
    playbackSpeech: "held_final_then_speech",
    heldText: "Okay, bye.",
  }),
  row("held final in the playback is discarded as echo (G1)", "Okay. Bye bye. Bye.", "Bye!", true, true, {
    playbackSpeech: "held_final",
  }),
  row("held final that ends with a goodbye is discarded (R2)", "Thanks, that's all.", "You are welcome. Goodbye.", true, true, {
    playbackSpeech: "held_final",
    heldText: "Okay, thanks, bye.",
  }),
  row("reply with a question mark", "Okay, take care.", "You too. Is there anything else?", true, false),
  row("reply interrupted by the user", "Okay. Bye bye. Bye.", "Bye! Thanks for calling.", true, false, { end: "interrupt" }),
  row("tool call in the turn", "Perfect, thanks. Bye!", "Order 1089 is on its way. Goodbye!", true, false, {
    tool: "tool_ran",
  }),
  row("tool call after the reply text", "Great, thanks. That's all, bye!", "Goodbye!", true, false, { tool: "tool_after_reply_text" }),
  row("closing phrase not at the end: that's all fine (F1)", "Okay, that's all fine. Tell me about your return policy", "Returns are free for 30 days.", false, false),
  row("closing phrase not at the end: take care of (F1)", "please take care of my refund", "Your refund is on its way.", false, false),
  row("closing phrase not at the end: see you (F1)", "I see you shipped it", "Yes, it shipped yesterday.", false, false),
  row("negation before the phrase (G3)", "Wait, I'm not ready to say goodbye", "Sure, take your time.", false, false),
  row("lead-in before the phrase with no question mark (G3)", "Can I ask one more thing before I say bye", "Of course. Go ahead.", false, false),
  row("want to say bye (G3)", "I don't want to say bye", "That is fine. I am here.", false, false),
  row("no closing phrase (control)", "What time is it?", "It is 3:45 PM right now.", false, false),
  row("goodbye with a question (control)", "Bye for now, but where is my order?", "I can check that. What is the order number.", false, false),
];

describe("G32: a turn that ends with a goodbye starts close_grace after the agent reply", () => {
  it.each(REPLY_ROWS)("$name -> grace $grace", (r) => {
    const { afterFinal, last, ev } = runReplyTurn(r);
    expect(afterFinal.state).toBe("THINKING");
    expect(afterFinal.closeAfterPlayback).toBe(r.endsWithGoodbye);
    expect(last.state.state).toBe("LISTENING");
    expect(last.state.closeAfterPlayback).toBe(false);
    expect(last.state.goodbyeTurnId).toBeNull();
    expectNoClose(last.result);

    if (!r.grace) {
      expect(last.state).toMatchObject({ closeRequested: false, closeGracePending: false });
      expect(graceSchedules(last.result)).toEqual([]);
      return;
    }
    expectGraceStarted(last);
    const beforeFire = last.state.echoSuspect ? discardEcho(last.state, ev).state : last.state;
    fireGrace(beforeFire, ev);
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
      { type: "log", level: "info", event: "close_requested", turnId: CAPTURE_TURN_ID },
      { type: "schedule_timeout", key: "silence", delayMs: CONFIG.silenceMs, gen: 1 },
      { type: "log", level: "info", event: "close_grace_started" },
      { type: "schedule_timeout", key: "close_grace", delayMs: 1500, gen: 1 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("an echo tail in the playback marks the capture as an echo suspect; it is no clear proof, so the call stays open (G1, P1)", () => {
    const { last, ev } = runReplyTurn(REPLY_ROWS.find((r) => r.playbackSpeech === "echo_tail")!);
    expect(last.state).toMatchObject({
      state: "LISTENING",
      captureTurnId: 3,
      captureOrigin: "playback",
      speechInProgress: true,
      echoSuspect: true,
    });
    const echoRef = last.result.effects.find((e) => e.type === "set_echo_reference");
    expect(echoRef).toMatchObject({ type: "set_echo_reference", turnId: 3 });
    expect(last.result.effects).toContainEqual({
      type: "log",
      level: "info",
      event: "close_kept_open",
      turnId: CAPTURE_TURN_ID,
      details: { captureTurnId: 3 },
    });
    expectKeptOpen(last);

    const end = apply(last.state, ev.vadEnd({ turnId: 3 }));
    expect(end.result.effects).toContainEqual(expect.objectContaining({ type: "log", event: "echo_discarded", turnId: 3 }));
    expectKeptOpen(end);
    expectSilenceScheduled(end);
  });
});

describe("G32: events in close_grace", () => {
  function graceState(): { readonly step: Step; readonly ev: Events } {
    const { last, ev } = runReplyTurn(REPLY_ROWS[0]!);
    expect(last.state.closeGracePending).toBe(true);
    return { step: last, ev };
  }

  it("VAD_SPEECH_CONFIRM cancels close_grace and keeps the close request; the late TIMEOUT is stale", () => {
    const { step, ev } = graceState();
    const gen = step.state.timerGen.close_grace;
    const speech = apply(step.state, ev.vadSpeechConfirm());
    expect(speech.state).toMatchObject({
      state: "LISTENING",
      captureTurnId: 3,
      speechInProgress: true,
      closeRequested: true,
      closeGracePending: false,
    });
    expect(graceCancels(speech.result)).toEqual([{ type: "cancel_timeout", key: "close_grace", gen }]);
    expect(speech.result.effects).toContainEqual({ type: "log", level: "info", event: "close_grace_cancelled", turnId: 3 });
    expectNoClose(speech.result);

    const late = apply(speech.state, ev.timeout({ key: "close_grace", gen }));
    expect(late.state).toBe(speech.state);
    expect(late.result.effects).toEqual([
      { type: "log", level: "debug", event: "stale_event", details: { eventType: "TIMEOUT" } },
    ]);
  });

  it("speech that starts late in the grace is confirmed before close_grace fires, so the call stays open (G4)", () => {
    expect(CONFIG.closeGraceMs).toBe(1500);
    expect(CONFIG.closeGraceMs).toBeGreaterThan(1000 + ONSET_CONFIRM_MS);
    const { step, ev } = graceState();
    const graceAt = ev.at(0); // the time of PLAYBACK_DONE, when close_grace started
    const gen = step.state.timerGen.close_grace;
    // The onset is 950 ms into the grace. The server VAD confirms it ONSET_CONFIRM_MS later.
    const confirm = apply(step.state, ev.vadSpeechConfirm({ at: graceAt + 950 + ONSET_CONFIRM_MS }));
    expect(confirm.state).toMatchObject({ closeRequested: true, closeGracePending: false });
    expect(graceCancels(confirm.result)).toEqual([{ type: "cancel_timeout", key: "close_grace", gen }]);
    const fireAt = graceAt + CONFIG.closeGraceMs;
    const late = apply(confirm.state, ev.timeout({ key: "close_grace", gen, at: fireAt }));
    expect(late.state).toBe(confirm.state);
    expectNoClose(late.result);
  });

  it("a noise capture with an empty final starts close_grace again with a new gen, and it fires (G2)", () => {
    const { step, ev } = graceState();
    const firstGen = step.state.timerGen.close_grace;
    const speech = apply(step.state, ev.vadSpeechConfirm());
    const end = apply(speech.state, ev.vadEnd({ turnId: 3 }));
    expect(end.state).toMatchObject({ captureTurnId: 3, closeRequested: true, closeGracePending: false });
    expect(graceSchedules(end.result)).toEqual([]);

    const empty = apply(end.state, ev.sttFinal({ turnId: 3, text: "", fromFinalize: true }));
    expect(empty.state.captureTurnId).toBeNull();
    expectGraceStarted(empty);
    expect(empty.state.timerGen.close_grace).toBe(firstGen + 1);

    const stale = apply(empty.state, ev.timeout({ key: "close_grace", gen: firstGen }));
    expect(stale.state).toBe(empty.state);
    fireGrace(empty.state, ev);
  });

  it("a held goodbye, then speech: VOICED_AFTER_REF cancels close_grace; a real user turn clears the close request (G1, G2)", () => {
    const { last, ev } = runReplyTurn(REPLY_ROWS.find((r) => r.playbackSpeech === "held_final_then_speech")!);
    expect(last.state).toMatchObject({ echoSuspect: true, heldFinalText: "Okay, bye.", closeRequested: true, closeGracePending: true });
    const gen = last.state.timerGen.close_grace;
    const voiced = apply(last.state, ev.voicedAfterRef({ captureTurnId: 3 }));
    expect(voiced.state).toMatchObject({ echoSuspect: false, captureFinalText: "", closeRequested: true, closeGracePending: false });
    expect(graceCancels(voiced.result)).toEqual([{ type: "cancel_timeout", key: "close_grace", gen }]);

    const end = apply(voiced.state, ev.vadEnd({ turnId: 3 }));
    const final = apply(end.state, ev.sttFinal({ turnId: 3, text: "Wait, one more thing.", fromFinalize: true }));
    expect(final.state).toMatchObject({
      state: "THINKING",
      activeTurnId: 3,
      turnUserText: "Wait, one more thing.",
      closeAfterPlayback: false,
      closeRequested: false,
      closeGracePending: false,
    });
    expect(graceSchedules(final.result)).toEqual([]);
    expect(final.result.effects.some((e) => e.type === "start_llm")).toBe(true);
  });

  it("a real turn in the grace gets no new close_grace after its reply (G2)", () => {
    const { step, ev } = graceState();
    let s = apply(step.state, ev.vadSpeechConfirm());
    s = apply(s.state, ev.vadEnd({ turnId: 3 }));
    s = apply(s.state, ev.sttFinal({ turnId: 3, text: "Where is order 1042?", fromFinalize: true }));
    expect(s.state).toMatchObject({ state: "THINKING", closeRequested: false, closeGracePending: false });
    const reqGen = s.state.reqGen;
    s = apply(s.state, ev.llmFirstToken({ turnId: 3, reqGen }));
    s = apply(s.state, ev.agentSentence({ turnId: 3, reqGen, idx: 0, text: "It arrives tomorrow." }));
    s = apply(s.state, ev.ttsFirstFlush({ turnId: 3, reqGen }));
    s = apply(s.state, ev.llmDone({ turnId: 3, reqGen, speakableChars: 20 }));
    s = apply(s.state, ev.firstAudio({ turnId: 3, reqGen }));
    s = apply(s.state, ev.ttsDone({ turnId: 3, reqGen, totalBytes: 48_000 }));
    const done = apply(s.state, ev.playbackDone({ turnId: 3, playedMs: 1000 }));
    expect(done.state).toMatchObject({ state: "LISTENING", closeRequested: false, closeGracePending: false });
    expect(graceSchedules(done.result)).toEqual([]);
    expectNoClose(done.result);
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
    expect(end.state).toMatchObject({ closeRequested: false, closeGracePending: false });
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
      closeRequested: true,
      closeGracePending: true,
      timerGen: { close_grace: 1, stt_final: 2, max_call: 1 },
    });
    const fired = apply(ctx, { type: "TIMEOUT", key: "close_grace", gen: 1, at: 9500 });
    expect(fired.state.state).toBe("ENDED");
    expect(fired.state).toMatchObject({ captureTurnId: null, closeRequested: false, closeGracePending: false });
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

type ClipEnd = "played" | "interrupted" | "echo_in_clip" | "speech_in_grace";

interface ClipRow {
  readonly user: string;
  readonly end: ClipEnd;
  readonly ended: boolean;
}

const CLIP_ROWS: readonly ClipRow[] = [
  { user: "Bye.", end: "played", ended: true },
  { user: "Okay, bye.", end: "interrupted", ended: false },
  { user: "Thank you, goodbye!", end: "echo_in_clip", ended: false },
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
      closeRequested: false,
    });
    expect(step.result.effects.some((e) => e.type === "start_llm" || e.type === "schedule_timeout")).toBe(false);

    if (r.end === "interrupted") {
      step = apply(step.state, ev.interrupt({ turnId: clipTurnId, playedMs: 200 }));
      expect(step.state).toMatchObject({
        state: "LISTENING",
        activeTurnId: null,
        closeAfterPlayback: false,
        closeRequested: false,
        closeGracePending: false,
      });
      expect(graceSchedules(step.result)).toEqual([]);
      expectNoClose(step.result);
      return;
    }
    if (r.end === "echo_in_clip") {
      step = apply(step.state, ev.vadSpeechConfirm());
      expect(step.state).toMatchObject({ state: "SPEAKING", captureOrigin: "playback", speechInProgress: true });
    }

    const done = apply(step.state, ev.playbackDone({ turnId: clipTurnId, playedMs: 777, wsRttMs: 20, at: ev.at(800) }));
    if (r.end === "echo_in_clip") {
      // P1: speech at PLAYBACK_DONE is no clear proof of the end.
      expect(done.state.echoSuspect).toBe(true);
      expect(done.result.effects).toContainEqual(expect.objectContaining({ event: "close_kept_open", turnId: clipTurnId }));
      expectKeptOpen(done);
      const end = apply(done.state, ev.vadEnd({ turnId: done.state.captureTurnId! }));
      expect(end.result.effects).toContainEqual(expect.objectContaining({ type: "log", event: "echo_discarded" }));
      expectKeptOpen(end);
      expectSilenceScheduled(end);
      return;
    }
    expectGraceStarted(done);
    expect(done.result.effects).toContainEqual({ type: "log", level: "info", event: "close_requested", turnId: clipTurnId });

    if (r.end === "speech_in_grace") {
      const speech = apply(done.state, ev.vadSpeechConfirm());
      expect(speech.state).toMatchObject({
        state: "LISTENING",
        speechInProgress: true,
        closeRequested: true,
        closeGracePending: false,
      });
      expect(graceCancels(speech.result)).toEqual([
        { type: "cancel_timeout", key: "close_grace", gen: done.state.timerGen.close_grace },
      ]);
      expectNoClose(speech.result);
      return;
    }
    fireGrace(done.state, ev);
  });
});

describe("G32 R2, F3, P1 and P2: a playback capture at the end of a closing turn", () => {
  const QUESTION = "Wait, where is my order";

  it("a held final that ends with a goodbye is discarded, and the call ends after the grace", () => {
    const r = REPLY_ROWS.find((x) => x.heldText === "Okay, thanks, bye.")!;
    const { last, ev } = runReplyTurn(r);
    expect(last.result.effects).toContainEqual({ type: "log", level: "debug", event: "held_final_discarded", turnId: 3 });
    expect(last.result.effects.some((e) => e.type === "start_llm")).toBe(false);
    expect(last.state).toMatchObject({ captureTurnId: null, heldFinalText: "" });
    expectGraceStarted(last);
    fireGrace(last.state, ev);
  });

  it.each([
    { name: "a speakerphone echo of the reply", user: "Thanks, that's all.", reply: "You are welcome.", heldText: "You are welcome." },
    { name: "a question", user: "Okay. Bye bye. Bye.", reply: "Bye!", heldText: QUESTION },
  ])("F3: $name as a held final is discarded at PLAYBACK_DONE; no turn starts, no close request, and the call stays open", (c) => {
    const { last } = runReplyTurn(row(c.name, c.user, c.reply, true, true, {
      playbackSpeech: "held_final",
      heldText: c.heldText,
    }));
    expect(last.result.effects).toContainEqual({ type: "log", level: "debug", event: "held_final_discarded", turnId: 3 });
    expect(last.result.effects).toContainEqual({
      type: "log",
      level: "info",
      event: "close_kept_open",
      turnId: CAPTURE_TURN_ID,
      details: { captureTurnId: 3 },
    });
    expect(last.result.effects.some((e) => e.type === "start_llm")).toBe(false);
    expect(last.state).toMatchObject({ heldFinalText: "" });
    expectKeptOpen(last);
    expectSilenceScheduled(last);
  });

  it("P2: a held question with speech after it stays in the echo-suspect capture; VOICED_AFTER_REF does not keep the held final (row 9)", () => {
    const { last, ev } = runReplyTurn(row("question, then more speech", "Okay. Bye bye. Bye.", "Bye!", true, true, {
      playbackSpeech: "held_final_then_speech",
      heldText: QUESTION,
    }));
    expect(last.state).toMatchObject({
      captureTurnId: 3,
      captureOrigin: "playback",
      heldFinalText: QUESTION,
      speechInProgress: true,
      echoSuspect: true,
    });
    expect(last.result.effects.some((e) => e.type === "set_echo_reference")).toBe(true);
    expect(last.result.effects).toContainEqual(expect.objectContaining({ event: "close_kept_open", turnId: CAPTURE_TURN_ID }));
    expectKeptOpen(last);

    const voiced = apply(last.state, ev.voicedAfterRef({ captureTurnId: 3 }));
    expect(voiced.state).toMatchObject({
      state: "LISTENING",
      captureFinalText: "",
      echoSuspect: false,
      closeRequested: false,
      closeGracePending: false,
    });
    expect(voiced.result.effects.some((e) => e.type === "start_llm")).toBe(false);

    const end = apply(voiced.state, ev.vadEnd({ turnId: 3 }));
    const final = apply(end.state, ev.sttFinal({ turnId: 3, text: "number 1042", fromFinalize: true }));
    expect(final.state).toMatchObject({ state: "THINKING", activeTurnId: 3, turnUserText: "number 1042", closeRequested: false });
    expect(final.result.effects).toContainEqual({ type: "send_transcript_final", turnId: 3, text: "number 1042" });
  });

  it("F3: a held question with speech after it and no VOICED_AFTER_REF is discarded as echo, and the call stays open", () => {
    const { last, ev } = runReplyTurn(row("question, then echo", "Okay. Bye bye. Bye.", "Bye!", true, true, {
      playbackSpeech: "held_final_then_speech",
      heldText: QUESTION,
    }));
    expectKeptOpen(last);
    const end = apply(last.state, ev.vadEnd({ turnId: 3 }));
    expect(end.result.effects).toContainEqual(expect.objectContaining({ type: "log", event: "echo_discarded", turnId: 3 }));
    expect(end.result.effects.some((e) => e.type === "start_llm")).toBe(false);
    expectKeptOpen(end);
    expectSilenceScheduled(end);
  });

  it("P2 regression: in a turn that is not a closing turn, an echo held final does not join the next user turn after VOICED_AFTER_REF", () => {
    const ECHO = "Order 1042 arrives tomorrow.";
    const { last, ev } = runReplyTurn(row("not a closing turn, echo then speech", "Where is order 1042?", ECHO, false, false, {
      playbackSpeech: "held_final_then_speech",
      heldText: ECHO,
    }));
    expect(last.state).toMatchObject({ echoSuspect: true, heldFinalText: ECHO, closeRequested: false });
    expect(last.result.effects).not.toContainEqual(expect.objectContaining({ event: "close_kept_open" }));

    const voiced = apply(last.state, ev.voicedAfterRef({ captureTurnId: 3 }));
    expect(voiced.state).toMatchObject({ echoSuspect: false, captureFinalText: "" });
    const end = apply(voiced.state, ev.vadEnd({ turnId: 3 }));
    const final = apply(end.state, ev.sttFinal({ turnId: 3, text: "And my refund", fromFinalize: true }));
    expect(final.state.state).toBe("THINKING");
    expect(final.state.turnUserText).toBe("And my refund");
    expect(final.state.turnUserText).not.toContain(ECHO);
    expect(final.result.effects).toContainEqual({ type: "send_transcript_final", turnId: 3, text: "And my refund" });
  });

  it("P1: VAD_END in the playback, then PLAYBACK_DONE before STT_FINAL: no close request, and the late final is stale", () => {
    const { last, ev } = runReplyTurn(REPLY_ROWS.find((r) => r.playbackSpeech === "pending_final")!);
    expect(last.result.effects).toContainEqual({
      type: "log",
      level: "info",
      event: "close_kept_open",
      turnId: CAPTURE_TURN_ID,
      details: { captureTurnId: 3 },
    });
    // Row 26 as before: the capture has no speech and no held final, so it is discarded and no turn starts.
    expect(last.state).toMatchObject({ captureTurnId: null, captureOrigin: null, sttTurnOpen: false, finalizeAt: null });
    expect(last.result.effects.some((e) => e.type === "start_llm")).toBe(false);
    expectKeptOpen(last);
    expectSilenceScheduled(last);

    const late = apply(last.state, ev.sttFinal({ turnId: 3, text: QUESTION, fromFinalize: true }));
    expect(late.result.effects.some((e) => e.type === "start_llm")).toBe(false);
    expect(late.state).toMatchObject({ state: "LISTENING", captureTurnId: null, closeRequested: false, closeGracePending: false });
    expect(graceSchedules(late.result)).toEqual([]);
    expectNoClose(late.result);
  });

  it("P1: in the goodbye clip of a goodbye-only turn, a final that is still pending at PLAYBACK_DONE keeps the call open", () => {
    const ev = createEventFactory(3900, 10);
    let step = apply(listeningCapture(), ev.sttFinal({ turnId: CAPTURE_TURN_ID, text: "Bye.", fromFinalize: true }));
    const clipTurnId = step.state.activeTurnId!;
    step = apply(step.state, ev.vadSpeechConfirm());
    const captureTurnId = step.state.captureTurnId!;
    step = apply(step.state, ev.vadEnd({ turnId: captureTurnId }));
    expect(step.state).toMatchObject({ state: "SPEAKING", sttTurnOpen: true, heldFinalText: "" });
    const done = apply(step.state, ev.playbackDone({ turnId: clipTurnId, playedMs: 777, wsRttMs: 20, at: ev.at(800) }));
    expect(done.result.effects).toContainEqual(expect.objectContaining({ event: "close_kept_open", turnId: clipTurnId }));
    expectKeptOpen(done);
    expectSilenceScheduled(done);
  });

  it("round 8 F3: an INTERRUPT that promotes a held echo \"Have a great day\" (row 27) cannot end the call", () => {
    const { last, ev } = runReplyTurn(row("held echo, then INTERRUPT", "Where is order 1042?", "It arrives tomorrow. Have a great day", false, false, {
      end: "interrupt",
      playbackSpeech: "held_final",
      heldText: "Have a great day",
    }));
    expect(last.state).toMatchObject({
      state: "THINKING",
      activeTurnId: 3,
      turnUserText: "Have a great day",
      closeAfterPlayback: false,
      closeRequested: false,
    });
    const done = playReply(last.state, ev, "You too. Goodbye.");
    expectKeptOpen(done);
  });

  it.each([
    { name: "the goodbye clip", interim: "Bye for now", clip: true },
    { name: "a reply", interim: "Okay, that's all, thanks, bye", clip: false },
  ])("round 8 F2: row 28 starts $name from an interim text; it cannot end the call", ({ interim, clip }) => {
    const ev = createEventFactory(3900, 10);
    // The user said "Bye for now, but where is my order", and the STT final did not come.
    const partial = apply(listeningCapture(), ev.sttPartial({ turnId: CAPTURE_TURN_ID, text: interim }));
    const timeout = apply(partial.state, ev.timeout({ key: "stt_final", gen: partial.state.timerGen.stt_final, turnId: CAPTURE_TURN_ID }));
    expect(timeout.state).toMatchObject({ closeAfterPlayback: false, closeRequested: false });
    let done: Step;
    if (clip) {
      expect(timeout.state).toMatchObject({ state: "SPEAKING", activeTurnKind: "clip" });
      expect(timeout.result.effects).toContainEqual(expect.objectContaining({ type: "send_clip", clip: "goodbye" }));
      done = apply(timeout.state, ev.playbackDone({ turnId: timeout.state.activeTurnId!, playedMs: 777 }));
    } else {
      expect(timeout.state).toMatchObject({ state: "THINKING", turnUserText: interim });
      done = playReply(timeout.state, ev, "You are welcome. Goodbye.");
    }
    expectKeptOpen(done);
    expectSilenceScheduled(done);
  });

  it("round 8: a text that an aborted turn carried (abort-and-merge) cannot end the call", () => {
    const ev = createEventFactory(3900, 10);
    const first = apply(listeningCapture(), ev.sttFinal({ turnId: CAPTURE_TURN_ID, text: "Thanks, that's all.", fromFinalize: true }));
    expect(first.state).toMatchObject({ state: "THINKING", closeAfterPlayback: true, ackPlaying: false });
    // The user speaks again before the reply: abortThinkingAndMerge carries the text.
    const merged = apply(first.state, ev.vadSpeechConfirm());
    expect(merged.state).toMatchObject({ state: "LISTENING", captureOrigin: "listening", turnUserText: "Thanks, that's all." });
    const end = apply(merged.state, ev.vadEnd({ turnId: merged.state.captureTurnId! }));
    const final = apply(end.state, ev.sttFinal({ turnId: merged.state.captureTurnId!, text: "Bye.", fromFinalize: true }));
    expect(final.state).toMatchObject({ state: "THINKING", turnUserText: "Thanks, that's all. Bye.", closeAfterPlayback: false });
    const done = playReply(final.state, ev, "You are welcome. Goodbye.");
    expectKeptOpen(done);
  });

  it("a held question with an INTERRUPT of the closing reply starts a turn from its text (row 27)", () => {
    const { last } = runReplyTurn(row("question, then INTERRUPT", "Okay. Bye bye. Bye.", "Bye! Thanks for calling.", true, false, {
      end: "interrupt",
      playbackSpeech: "held_final",
      heldText: QUESTION,
    }));
    expect(last.state).toMatchObject({
      state: "THINKING",
      activeTurnId: 3,
      turnUserText: QUESTION,
      closeAfterPlayback: false,
      closeRequested: false,
      closeGracePending: false,
    });
    expect(last.result.effects).toContainEqual({ type: "send_transcript_final", turnId: 3, text: QUESTION });
    expect(graceSchedules(last.result)).toEqual([]);
    expectNoClose(last.result);
  });

  it.each(["playback_done", "interrupt"] as const)("a held question in the goodbye clip of a goodbye-only turn, then %s", (end) => {
    const ev = createEventFactory(3900, 10);
    let step = apply(listeningCapture(), ev.sttFinal({ turnId: CAPTURE_TURN_ID, text: "Bye.", fromFinalize: true }));
    const clipTurnId = step.state.activeTurnId!;
    step = apply(step.state, ev.vadSpeechConfirm());
    const captureTurnId = step.state.captureTurnId!;
    step = apply(step.state, ev.vadEnd({ turnId: captureTurnId }));
    step = apply(step.state, ev.sttFinal({ turnId: captureTurnId, text: "Wait, where is my order?", fromFinalize: true }));
    expect(step.state.heldFinalText).toBe("Wait, where is my order?");

    if (end === "interrupt") {
      const interrupt = apply(step.state, ev.interrupt({ turnId: clipTurnId, playedMs: 300 }));
      expect(interrupt.state).toMatchObject({
        state: "THINKING",
        activeTurnId: captureTurnId,
        turnUserText: "Wait, where is my order?",
        closeRequested: false,
        closeGracePending: false,
      });
      expect(graceSchedules(interrupt.result)).toEqual([]);
      expectNoClose(interrupt.result);
      return;
    }
    const done = apply(step.state, ev.playbackDone({ turnId: clipTurnId, playedMs: 777, wsRttMs: 20, at: ev.at(800) }));
    expect(done.result.effects).toContainEqual({ type: "log", level: "debug", event: "held_final_discarded", turnId: captureTurnId });
    expect(done.result.effects).toContainEqual(expect.objectContaining({ event: "close_kept_open", turnId: clipTurnId }));
    expect(done.result.effects.some((e) => e.type === "start_llm")).toBe(false);
    expectKeptOpen(done);
    expectSilenceScheduled(done);
  });

  it("a held final in a turn that is not a closing turn keeps row 26: it is discarded and no turn starts", () => {
    const { last } = runReplyTurn(row("not a closing turn", "What time is it?", "It is 3:45 PM right now.", false, false, {
      playbackSpeech: "held_final",
      heldText: QUESTION,
    }));
    expect(last.state).toMatchObject({
      state: "LISTENING",
      captureTurnId: null,
      heldFinalText: "",
      closeRequested: false,
      closeGracePending: false,
    });
    expect(last.result.effects).toContainEqual({ type: "log", level: "debug", event: "held_final_discarded", turnId: 3 });
    expect(last.result.effects.some((e) => e.type === "start_llm")).toBe(false);
  });
});

describe("G32 F1: slow STT, echo and STT errors in close_grace", () => {
  /** The grace state, then a capture that ends with VAD_END and has no final yet. */
  function graceCaptureEnded(): { readonly end: Step; readonly ev: Events; readonly firstGen: number } {
    const { last, ev } = runReplyTurn(REPLY_ROWS[0]!);
    expect(last.state.closeGracePending).toBe(true);
    const firstGen = last.state.timerGen.close_grace;
    const speech = apply(last.state, ev.vadSpeechConfirm());
    const end = apply(speech.state, ev.vadEnd({ turnId: 3 }));
    expect(end.state).toMatchObject({ captureTurnId: 3, closeRequested: true, closeGracePending: false });
    return { end, ev, firstGen };
  }

  function sttFinalTimeout(from: SessionContext, ev: Events): Step {
    return apply(from, ev.timeout({ key: "stt_final", gen: from.timerGen.stt_final, turnId: 3 }));
  }

  it("F1: a confirmed capture with slow STT gets the fallback clip; the clip clears the close request, and the call stays open", () => {
    const { end, ev, firstGen } = graceCaptureEnded();
    expect(end.state).toMatchObject({ echoSuspect: false, speechInProgress: false });
    const timeout = sttFinalTimeout(end.state, ev);
    expect(timeout.state).toMatchObject({
      state: "SPEAKING",
      activeTurnKind: "clip",
      captureTurnId: null,
      closeAfterPlayback: false,
      closeRequested: false,
      closeGracePending: false,
    });
    expect(timeout.result.effects).toContainEqual(expect.objectContaining({ type: "send_clip", clip: "fallback" }));
    expect(timeout.result.effects).toContainEqual(
      expect.objectContaining({ type: "persist_error", turnId: 3, stage: "stt", code: "stt_timeout", recoverable: true }),
    );
    expect(timeout.result.effects).not.toContainEqual(expect.objectContaining({ event: "close_noise_discarded" }));

    const done = apply(timeout.state, ev.playbackDone({ turnId: timeout.state.activeTurnId!, playedMs: 600, wsRttMs: 20 }));
    expect(done.state).toMatchObject({ state: "LISTENING", closeRequested: false, closeGracePending: false });
    expect(graceSchedules(done.result)).toEqual([]);
    expect(done.result.effects).toContainEqual({
      type: "schedule_timeout",
      key: "silence",
      delayMs: CONFIG.silenceMs,
      gen: done.state.timerGen.silence,
    });
    expectNoClose(done.result);
    const late = apply(done.state, ev.timeout({ key: "close_grace", gen: firstGen, at: ev.at(CONFIG.closeGraceMs) }));
    expect(late.state).toBe(done.state);
    expectNoClose(late.result);
  });

  it("F1: an echo-suspect capture in the grace (a held goodbye, then speech) gets no stt_final timer; VAD_END discards it as echo, and close_grace continues", () => {
    const { last, ev } = runReplyTurn(REPLY_ROWS.find((r) => r.playbackSpeech === "held_final_then_speech")!);
    expect(last.state).toMatchObject({ echoSuspect: true, closeRequested: true, closeGracePending: true });
    const gen = last.state.timerGen.close_grace;
    const end = apply(last.state, ev.vadEnd({ turnId: 3 }));
    expect(end.result.effects.some((e) => e.type === "schedule_timeout" && e.key === "stt_final")).toBe(false);
    expect(end.result.effects).toContainEqual(expect.objectContaining({ type: "log", event: "echo_discarded", turnId: 3 }));
    expect(end.state).toMatchObject({ captureTurnId: null, closeRequested: true, closeGracePending: true });
    expect(end.state.timerGen.close_grace).toBe(gen);
    fireGrace(end.state, ev);
  });

  it("F1: TIMEOUT(stt_final) with interim text starts a turn and clears the close request", () => {
    const { end, ev } = graceCaptureEnded();
    const partial = apply(end.state, ev.sttPartial({ turnId: 3, text: "where is my" }));
    const timeout = sttFinalTimeout(partial.state, ev);
    expect(timeout.state).toMatchObject({
      state: "THINKING",
      activeTurnId: 3,
      turnUserText: "where is my",
      closeRequested: false,
      closeGracePending: false,
    });
    expect(timeout.result.effects.some((e) => e.type === "start_llm")).toBe(true);
    expect(graceSchedules(timeout.result)).toEqual([]);
  });

  it("control: with no close request, TIMEOUT(stt_final) with no text plays the fallback clip", () => {
    const ev = createEventFactory(3900, 10);
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 2,
      captureOrigin: "listening",
      nextTurnId: 3,
      finalizeAt: 3400,
      speechInProgress: false,
      sttTurnOpen: true,
      timerGen: { stt_final: 1, max_call: 1 },
    });
    const timeout = apply(ctx, ev.timeout({ key: "stt_final", gen: 1, turnId: 2 }));
    expect(timeout.state).toMatchObject({ state: "SPEAKING", activeTurnKind: "clip", closeAfterPlayback: false });
    expect(timeout.result.effects).toContainEqual(
      expect.objectContaining({ type: "send_clip", clip: "fallback" }),
    );
  });

  type ErrorKind = "stage_error_after_speech" | "stage_error_in_speech" | "stt_drop_after_speech";
  const ERROR_ROWS: readonly { readonly kind: ErrorKind }[] = [
    { kind: "stage_error_after_speech" },
    { kind: "stage_error_in_speech" },
    { kind: "stt_drop_after_speech" },
  ];

  it.each(ERROR_ROWS)("$kind in the grace gives a fallback clip that clears the close request; the call does not end after it", ({ kind }) => {
    const { last, ev } = runReplyTurn(REPLY_ROWS[0]!);
    const firstGen = last.state.timerGen.close_grace;
    let step = apply(last.state, ev.vadSpeechConfirm());
    if (kind === "stage_error_in_speech") {
      step = apply(step.state, ev.stageError({ stage: "stt", turnId: 3, code: "stt_error", recoverable: true }));
      expect(step.state).toMatchObject({ state: "LISTENING", fallbackPending: true, closeRequested: true });
      step = apply(step.state, ev.vadEnd({ turnId: 3 }));
    } else {
      step = apply(step.state, ev.vadEnd({ turnId: 3 }));
      step =
        kind === "stt_drop_after_speech"
          ? apply(step.state, ev.sttDrop())
          : apply(step.state, ev.stageError({ stage: "stt", turnId: 3, code: "stt_error", recoverable: true }));
    }
    expect(step.state).toMatchObject({
      state: "SPEAKING",
      activeTurnKind: "clip",
      closeAfterPlayback: false,
      closeRequested: false,
      closeGracePending: false,
    });
    expect(step.result.effects).toContainEqual(expect.objectContaining({ type: "send_clip", clip: "fallback" }));

    const done = apply(step.state, ev.playbackDone({ turnId: step.state.activeTurnId!, playedMs: 600, wsRttMs: 20 }));
    expect(done.state).toMatchObject({ state: "LISTENING", closeRequested: false, closeGracePending: false });
    expect(graceSchedules(done.result)).toEqual([]);
    expect(done.result.effects).not.toContainEqual(expect.objectContaining({ event: "close_requested" }));
    expect(done.result.effects).toContainEqual({
      type: "schedule_timeout",
      key: "silence",
      delayMs: CONFIG.silenceMs,
      gen: done.state.timerGen.silence,
    });
    expectNoClose(done.result);

    const late = apply(done.state, ev.timeout({ key: "close_grace", gen: firstGen, at: ev.at(CONFIG.closeGraceMs) }));
    expect(late.state).toBe(done.state);
    expectNoClose(late.result);
  });
});
