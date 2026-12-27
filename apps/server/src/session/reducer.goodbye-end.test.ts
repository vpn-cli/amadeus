// Rule G32 (amends G28 and G30): after a goodbye of the user and a goodbye of the agent, the call ends.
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

/** The close effects of an end after a goodbye, in the order of rows 26 and 34 (max_call gen 1). */
function closeEffects(at: number): Effect[] {
  return [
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

type ToolUse = "none" | "tool_ran" | "tool_after_reply_text";
type ReplyEnd = "playback_done" | "interrupt";

interface ReplyRow {
  readonly name: string;
  readonly user: string;
  readonly reply: string;
  readonly tool: ToolUse;
  readonly end: ReplyEnd;
  /** VAD_SPEECH_CONFIRM in SPEAKING opens a capture from the playback before the end event. */
  readonly speechInPlayback: boolean;
  readonly closingTurn: boolean;
  readonly expected: "ENDED" | "LISTENING";
}

/**
 * Runs one reply turn from STT_FINAL to PLAYBACK_DONE or INTERRUPT.
 * Returns the state after STT_FINAL and the last step.
 */
function runReplyTurn(row: ReplyRow): { readonly afterFinal: SessionContext; readonly last: Step; readonly at: number } {
  const ev = createEventFactory(3900, 10);
  let step = apply(listeningCapture(), ev.sttFinal({ turnId: CAPTURE_TURN_ID, text: row.user, fromFinalize: true }));
  const afterFinal = step.state;
  const turnId = CAPTURE_TURN_ID;

  if (row.tool === "tool_ran") {
    step = apply(step.state, ev.llmToolCall({
      turnId,
      reqGen: step.state.reqGen,
      calls: [{ callId: "call-1089", name: "get_order_status" }],
      preToolText: "",
    }));
    step = apply(step.state, ev.toolResult({ turnId, reqGen: step.state.reqGen, callId: "call-1089", name: "get_order_status" }));
  }

  step = apply(step.state, ev.llmFirstToken({ turnId, reqGen: step.state.reqGen }));
  step = apply(step.state, ev.agentSentence({ turnId, reqGen: step.state.reqGen, idx: 0, text: row.reply }));
  step = apply(step.state, ev.ttsFirstFlush({ turnId, reqGen: step.state.reqGen }));
  if (row.tool === "tool_after_reply_text") {
    step = apply(step.state, ev.llmToolCall({
      turnId,
      reqGen: step.state.reqGen,
      calls: [{ callId: "call-late", name: "get_order_status" }],
      preToolText: "",
    }));
  }
  step = apply(step.state, ev.llmDone({ turnId, reqGen: step.state.reqGen, speakableChars: row.reply.length }));
  step = apply(step.state, ev.firstAudio({ turnId, reqGen: step.state.reqGen }));
  expect(step.state.state).toBe("SPEAKING");
  step = apply(step.state, ev.ttsDone({ turnId, reqGen: step.state.reqGen, totalBytes: 48_000 }));
  if (row.speechInPlayback) {
    step = apply(step.state, ev.vadSpeechConfirm());
    expect(step.state.captureOrigin).toBe("playback");
  }

  const at = ev.at(500);
  const endEvent: ReducerEvent =
    row.end === "playback_done"
      ? ev.playbackDone({ turnId, playedMs: 1000, wsRttMs: 20, at })
      : ev.interrupt({ turnId, playedMs: 400, at });
  return { afterFinal, last: apply(step.state, endEvent), at };
}

const REPLY_ROWS: readonly ReplyRow[] = [
  {
    name: "closing turn, reply with no question mark, played to its end",
    user: "Okay. Bye bye. Bye.",
    reply: "Bye!",
    tool: "none",
    end: "playback_done",
    speechInPlayback: false,
    closingTurn: true,
    expected: "ENDED",
  },
  {
    name: "closing turn (that's all), reply with no question mark, played to its end",
    user: "Thanks. That's all.",
    reply: "You are welcome. Have a great day.",
    tool: "none",
    end: "playback_done",
    speechInPlayback: false,
    closingTurn: true,
    expected: "ENDED",
  },
  {
    name: "closing turn, reply with a question mark",
    user: "Okay, take care.",
    reply: "You too. Is there anything else?",
    tool: "none",
    end: "playback_done",
    speechInPlayback: false,
    closingTurn: true,
    expected: "LISTENING",
  },
  {
    name: "closing turn, reply interrupted by the user",
    user: "Okay. Bye bye. Bye.",
    reply: "Bye! Thanks for calling.",
    tool: "none",
    end: "interrupt",
    speechInPlayback: false,
    closingTurn: true,
    expected: "LISTENING",
  },
  {
    name: "closing turn with a tool call",
    user: "Perfect, thanks for checking order 1089. Bye!",
    reply: "Order 1089 is on its way. Goodbye!",
    tool: "tool_ran",
    end: "playback_done",
    speechInPlayback: false,
    closingTurn: true,
    expected: "LISTENING",
  },
  {
    name: "closing turn with a tool call after the reply text",
    user: "Great, thanks. That's all, bye!",
    reply: "Goodbye!",
    tool: "tool_after_reply_text",
    end: "playback_done",
    speechInPlayback: false,
    closingTurn: true,
    expected: "LISTENING",
  },
  {
    name: "closing turn, speech in the playback with no INTERRUPT",
    user: "Okay. Bye bye. Bye.",
    reply: "Bye!",
    tool: "none",
    end: "playback_done",
    speechInPlayback: true,
    closingTurn: true,
    expected: "ENDED",
  },
  {
    name: "turn that is not a closing turn (control)",
    user: "What time is it?",
    reply: "It is 3:45 PM right now.",
    tool: "none",
    end: "playback_done",
    speechInPlayback: false,
    closingTurn: false,
    expected: "LISTENING",
  },
  {
    name: "goodbye with a question is not a closing turn (control)",
    user: "Bye for now, but where is my order?",
    reply: "I can check that. What is the order number.",
    tool: "none",
    end: "playback_done",
    speechInPlayback: false,
    closingTurn: false,
    expected: "LISTENING",
  },
];

describe("G32: a closing turn (G28) ends the call after the agent reply", () => {
  it.each(REPLY_ROWS)("$name -> $expected", (row) => {
    const { afterFinal, last, at } = runReplyTurn(row);
    expect(afterFinal.state).toBe("THINKING");
    expect(afterFinal.closeAfterReply).toBe(row.closingTurn);
    expect(last.state.state).toBe(row.expected);
    expect(last.state.closeAfterReply).toBe(false);

    if (row.expected === "ENDED") {
      const tail = closeEffects(at);
      expect(last.result.effects.slice(last.result.effects.length - tail.length)).toEqual(tail);
      expect(last.result.effects.filter((e) => e.type === "send_call_ended")).toHaveLength(1);
      expect(last.state.captureTurnId).toBeNull();
      expect(last.state.activeTurnId).toBeNull();
    } else {
      expectNoClose(last.result);
      expect(last.state.goodbyeTurnId).toBeNull();
    }
  });

  it("PLAYBACK_DONE of a closing reply commits the turn, sends turn_metrics, then ends the call", () => {
    const row = REPLY_ROWS[0]!;
    const { last, at } = runReplyTurn(row);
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
      { type: "log", level: "info", event: "closing_turn_end", turnId: CAPTURE_TURN_ID },
      ...closeEffects(at),
    ]);
  });

  it("an open capture from the playback is discarded and named in the closing_turn_end log", () => {
    const row = REPLY_ROWS.find((r) => r.speechInPlayback)!;
    const { last } = runReplyTurn(row);
    expect(last.result.effects).toContainEqual({
      type: "log",
      level: "info",
      event: "closing_turn_end",
      turnId: CAPTURE_TURN_ID,
      details: { discardedCaptureTurnId: 3 },
    });
    expect(last.state).toMatchObject({
      state: "ENDED",
      captureTurnId: null,
      captureOrigin: null,
      speechInProgress: false,
      sttTurnOpen: false,
    });
  });
});

type ClipEnd = "playback_done" | "goodbye_close";

interface ClipRow {
  readonly user: string;
  readonly end: ClipEnd;
  /** VAD_SPEECH_CONFIRM and INTERRUPT in the clip, before the end event. */
  readonly speechInClip: boolean;
}

const CLIP_ROWS: readonly ClipRow[] = [
  { user: "Bye.", end: "playback_done", speechInClip: false },
  { user: "Okay, bye.", end: "goodbye_close", speechInClip: false },
  { user: "Thank you, goodbye!", end: "playback_done", speechInClip: true },
  { user: "Bye bye.", end: "goodbye_close", speechInClip: true },
];

describe("G32: a goodbye-only turn (G30) ends the call after the goodbye clip", () => {
  it.each(CLIP_ROWS)("'$user', end by $end, speech in the clip $speechInClip -> ENDED", (row) => {
    const ev = createEventFactory(3900, 10);
    let step = apply(listeningCapture(), ev.sttFinal({ turnId: CAPTURE_TURN_ID, text: row.user, fromFinalize: true }));
    const clipTurnId = step.state.activeTurnId!;
    expect(step.state).toMatchObject({
      state: "SPEAKING",
      activeTurnKind: "clip",
      goodbyeTurnId: clipTurnId,
      goodbyeEndReason: "user_end_call",
      closeAfterReply: false,
    });
    expect(step.result.effects.some((e) => e.type === "start_llm")).toBe(false);
    expect(step.result.effects).toContainEqual({
      type: "schedule_timeout",
      key: "goodbye_close",
      delayMs: CONFIG.clips.goodbye.bytes / 48 + CONFIG.goodbyeCloseGraceMs,
      gen: 1,
    });

    if (row.speechInClip) {
      // The existing goodbye path ignores user speech in the clip, so the call still ends.
      const before = step.state;
      step = apply(step.state, ev.vadSpeechConfirm());
      expect(step.state).toBe(before);
      step = apply(step.state, ev.interrupt({ turnId: clipTurnId, playedMs: 200 }));
      expect(step.state).toBe(before);
      expectNoClose(step.result);
    }

    const at = ev.at(800);
    const endEvent: ReducerEvent =
      row.end === "playback_done"
        ? ev.playbackDone({ turnId: clipTurnId, playedMs: 777, wsRttMs: 20, at })
        : ev.timeout({ key: "goodbye_close", gen: 1, at });
    const last = apply(step.state, endEvent);
    expect(last.state.state).toBe("ENDED");
    const expected: Effect[] =
      row.end === "playback_done"
        ? [{ type: "cancel_timeout", key: "goodbye_close", gen: 1 }, ...closeEffects(at)]
        : closeEffects(at);
    expect(last.result.effects).toEqual(expected);
  });
});
