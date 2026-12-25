import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { createInitialContext, DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import { RESUME_PAUSED_MS_MAX } from "./reducer.js";
import type { Effect, ReduceResult, SessionContext } from "./types.js";

/** Effect types that row 45 must never give (the turn continues). */
const FORBIDDEN_RESUME_EFFECTS: ReadonlySet<Effect["type"]> = new Set<Effect["type"]>([
  "abort_turn",
  "commit_agent_turn",
  "flush_turn_metrics",
  "send_turn_metrics",
  "send_state",
  "schedule_timeout",
  "cancel_timeout",
]);

function resume(
  ctx: SessionContext,
  opts: { readonly turnId: number; readonly playedMs: number; readonly pausedMs: number },
): ReduceResult {
  const res = reduceWithState(ctx, ev.resume(opts), DEFAULT_SESSION_CONFIG);
  expect(res.effects.filter((e) => FORBIDDEN_RESUME_EFFECTS.has(e.type))).toEqual([]);
  return res;
}

function falseInterruptLog(
  turnId: number,
  playedMs: number,
  pausedMs: number,
  pausedMsCapped: boolean,
): Effect {
  return {
    type: "log",
    level: "info",
    event: "false_interrupt",
    turnId,
    details: { playedMs, pausedMs, pausedMsCapped },
  };
}

function staleResume(receivedTurnId: number): Effect {
  return {
    type: "log",
    level: "debug",
    event: "stale_event",
    details: { eventType: "RESUME", receivedTurnId },
  };
}

function speakingReply(overrides: Partial<SessionContext> = {}): SessionContext {
  return makeContext({
    state: "SPEAKING",
    activeTurnId: 3,
    activeTurnKind: "reply",
    reqGen: 2,
    ackSentForTurn: true,
    sentences: [
      { idx: 0, text: "Your order 1042 has shipped." },
      { idx: 1, text: "It arrives tomorrow." },
    ],
    timerGen: { tts_stall: 1 },
    ...overrides,
  });
}

function thinkingAck(overrides: Partial<SessionContext> = {}): SessionContext {
  return makeContext({
    state: "THINKING",
    activeTurnId: 3,
    activeTurnKind: "reply",
    reqGen: 2,
    ackSentForTurn: true,
    ackPlaying: true,
    ackPausedMs: 0,
    timerGen: { ack_end: 1, tool: 1 },
    ...overrides,
  });
}

describe("session reducer — row 45 (RESUME)", () => {
  it("#45 RESUME_PAUSED_MS_MAX is 5000 ms and the initial ackPausedMs is 0", () => {
    expect(RESUME_PAUSED_MS_MAX).toBe(5000);
    expect(createInitialContext("s", DEFAULT_SESSION_CONFIG).ackPausedMs).toBe(0);
  });

  // The state does not change.
  it("#45 RESUME IDLE is ignored (no active session)", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = resume(ctx, { turnId: 1, playedMs: 120, pausedMs: 250 });
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  it("#45 RESUME ENDED is ignored (session ended)", () => {
    const ctx = makeContext({ state: "ENDED", activeTurnId: 3, activeTurnKind: "reply" });
    const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  it("#45 RESUME SPEAKING for a clip turn with the active turn ID is ignored", () => {
    const ctx = makeContext({ state: "SPEAKING", activeTurnId: 3, activeTurnKind: "clip" });
    const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  it("#45 RESUME SPEAKING for the goodbye clip is ignored", () => {
    const ctx = makeContext({
      state: "SPEAKING",
      activeTurnId: 3,
      activeTurnKind: "clip",
      goodbyeTurnId: 3,
    });
    const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([]);
  });

  it("#45 RESUME LISTENING with no active turn is stale", () => {
    const ctx = makeContext({ state: "LISTENING", activeTurnId: null });
    const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([staleResume(3)]);
  });

  it.each<{ readonly name: string; readonly ctx: SessionContext }>([
    { name: "THINKING", ctx: thinkingAck() },
    { name: "SPEAKING", ctx: speakingReply() },
  ])("#45 RESUME $name with a turn ID that is not the active turn is stale", ({ ctx }) => {
    const res = resume(ctx, { turnId: 4, playedMs: 120, pausedMs: 250 });
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([staleResume(4)]);
  });

  it("#45 RESUME THINKING before the ack (!ackSentForTurn) is stale", () => {
    const ctx = thinkingAck({ ackSentForTurn: false, ackPlaying: false });
    const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    expect(res.state).toBe(ctx);
    expect(res.effects).toEqual([staleResume(3)]);
  });

  // SPEAKING, active reply turn: the turn continues.
  it("#45 RESUME SPEAKING reply continues the turn and logs false_interrupt", () => {
    const ctx = speakingReply();
    const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    expect(res.effects).toEqual([falseInterruptLog(3, 120, 250, false)]);
    expect(res.state).toEqual(ctx);
  });

  it("#45 RESUME SPEAKING reply with pausedMs 5000 is not capped", () => {
    const ctx = speakingReply();
    const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 5000 });
    expect(res.effects).toEqual([falseInterruptLog(3, 120, 5000, false)]);
    expect(res.state).toEqual(ctx);
  });

  it("#45 RESUME SPEAKING reply with pausedMs 20000 applies the maximum", () => {
    const ctx = speakingReply();
    const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 20_000 });
    expect(res.effects).toEqual([falseInterruptLog(3, 120, 5000, true)]);
    expect(res.state).toEqual(ctx);
  });

  // A capture from the playback.
  it.each<{ readonly name: string; readonly make: (o: Partial<SessionContext>) => SessionContext }>([
    { name: "SPEAKING", make: speakingReply },
    { name: "THINKING", make: thinkingAck },
  ])(
    "#45 RESUME $name with an ended playback capture and heldFinalText discards the capture",
    ({ make }) => {
      const ctx = make({
        captureTurnId: 4,
        captureOrigin: "playback",
        speechInProgress: false,
        heldFinalText: "uh huh",
      });
      const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
      expect(res.effects).toEqual([
        falseInterruptLog(3, 120, 250, false),
        { type: "log", level: "debug", event: "held_final_discarded", turnId: 4 },
      ]);
      expect(res.state.captureTurnId).toBeNull();
      expect(res.state.captureOrigin).toBeNull();
      expect(res.state.heldFinalText).toBe("");
      expect(res.state.state).toBe(ctx.state);
      expect(res.state.activeTurnId).toBe(3);
      expect(res.state.reqGen).toBe(2);
    },
  );

  it.each<{ readonly name: string; readonly make: (o: Partial<SessionContext>) => SessionContext }>([
    { name: "SPEAKING", make: speakingReply },
    { name: "THINKING", make: thinkingAck },
  ])(
    "#45 RESUME $name with an ended playback capture and no heldFinalText clears the capture",
    ({ make }) => {
      const ctx = make({
        captureTurnId: 4,
        captureOrigin: "playback",
        speechInProgress: false,
        heldFinalText: "",
      });
      const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
      expect(res.effects).toEqual([falseInterruptLog(3, 120, 250, false)]);
      expect(res.state.captureTurnId).toBeNull();
    },
  );

  it.each<{ readonly name: string; readonly make: (o: Partial<SessionContext>) => SessionContext }>([
    { name: "SPEAKING", make: speakingReply },
    { name: "THINKING", make: thinkingAck },
  ])(
    "#45 RESUME $name with a playback capture in speech keeps the capture",
    ({ make }) => {
      const ctx = make({
        captureTurnId: 4,
        captureOrigin: "playback",
        speechInProgress: true,
        heldFinalText: "",
      });
      const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
      expect(res.effects).toEqual([falseInterruptLog(3, 120, 250, false)]);
      expect(res.state.captureTurnId).toBe(4);
      expect(res.state.captureOrigin).toBe("playback");
    },
  );

  // THINKING while the ack plays: ack_end moves later.
  it("#45 RESUME THINKING while the ack plays adds pausedMs to ackPausedMs", () => {
    const ctx = thinkingAck();
    const first = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    expect(first.effects).toEqual([falseInterruptLog(3, 120, 250, false)]);
    expect(first.state.state).toBe("THINKING");
    expect(first.state).toEqual({ ...ctx, ackPausedMs: 250 });

    const second = resume(first.state, { turnId: 3, playedMs: 140, pausedMs: 300 });
    expect(second.effects).toEqual([falseInterruptLog(3, 140, 300, false)]);
    expect(second.state).toEqual({ ...ctx, ackPausedMs: 550 });
  });

  it("#45 RESUME THINKING while the ack plays keeps ackPausedMs at the maximum", () => {
    const ctx = thinkingAck();
    const first = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 20_000 });
    expect(first.effects).toEqual([falseInterruptLog(3, 120, 5000, true)]);
    expect(first.state.ackPausedMs).toBe(5000);

    const second = resume(first.state, { turnId: 3, playedMs: 140, pausedMs: 20_000 });
    expect(second.effects).toEqual([falseInterruptLog(3, 140, 5000, true)]);
    expect(second.state.ackPausedMs).toBe(5000);
    expect(second.state).toEqual({ ...ctx, ackPausedMs: 5000 });
  });

  it("#45 RESUME THINKING after the ack ended logs false_interrupt and keeps ackPausedMs 0", () => {
    const ctx = thinkingAck({ ackPlaying: false });
    const res = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    expect(res.effects).toEqual([falseInterruptLog(3, 120, 250, false)]);
    expect(res.state.ackPausedMs).toBe(0);
    expect(res.state).toEqual(ctx);
  });

  // Row 44 uses ackPausedMs.
  it("#44 TIMEOUT(ack_end) THINKING with ackPausedMs>0 schedules ack_end again and keeps ackPlaying", () => {
    const ctx = thinkingAck({ ackPausedMs: 250 });
    expect(ctx.timerGen.ack_end).toBe(1);
    const again = reduceWithState(
      ctx,
      ev.timeout({ key: "ack_end", gen: 1, turnId: 3 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(again.effects).toEqual([
      { type: "schedule_timeout", key: "ack_end", delayMs: 250, gen: 2, turnId: 3 },
    ]);
    expect(again.state.ackPausedMs).toBe(0);
    expect(again.state.ackPlaying).toBe(true);
    expect(again.state.timerGen.ack_end).toBe(2);
    expect(again.state.state).toBe("THINKING");

    const ended = reduceWithState(
      again.state,
      ev.timeout({ key: "ack_end", gen: 2, turnId: 3 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(ended.state.ackPlaying).toBe(false);
    expect(ended.state.ackPausedMs).toBe(0);
  });

  it("#23 FIRST_AUDIO THINKING with ackPausedMs>0 resets ackPausedMs to 0", () => {
    const ctx = thinkingAck({ ackPausedMs: 250 });
    const res = reduceWithState(
      ctx,
      ev.firstAudio({ turnId: 3, reqGen: 2 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("SPEAKING");
    expect(res.state.ackPlaying).toBe(false);
    expect(res.state.ackPausedMs).toBe(0);
  });

  // Rows 26 and 27 keep their effects after a RESUME.
  it("#45 then #26 PLAYBACK_DONE: the turn ends ok with the same effects as with no RESUME", () => {
    const ctx = speakingReply();
    const resumed = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    const done = ev.playbackDone({ turnId: 3, playedMs: 2400, at: 5000 });
    const after = reduceWithState(resumed.state, done, DEFAULT_SESSION_CONFIG);
    const direct = reduceWithState(ctx, done, DEFAULT_SESSION_CONFIG);
    expect(after.effects).toContainEqual({
      type: "flush_turn_metrics",
      turnId: 3,
      outcome: "ok",
      interrupted: false,
    });
    expect(after.effects).toEqual(direct.effects);
    expect(after.state).toEqual(direct.state);
  });

  it("#45 then #27 INTERRUPT: the turn is aborted with the same effects as with no RESUME", () => {
    const ctx = speakingReply();
    const resumed = resume(ctx, { turnId: 3, playedMs: 120, pausedMs: 250 });
    const interrupt = ev.interrupt({ turnId: 3, playedMs: 900, at: 6000 });
    const after = reduceWithState(resumed.state, interrupt, DEFAULT_SESSION_CONFIG);
    const direct = reduceWithState(ctx, interrupt, DEFAULT_SESSION_CONFIG);
    expect(after.effects).toContainEqual(
      expect.objectContaining({ type: "abort_turn", turnId: 3 }),
    );
    expect(after.effects).toContainEqual({
      type: "flush_turn_metrics",
      turnId: 3,
      outcome: "interrupted",
      interrupted: true,
    });
    expect(after.effects).toEqual(direct.effects);
    expect(after.state).toEqual(direct.state);
  });
});
