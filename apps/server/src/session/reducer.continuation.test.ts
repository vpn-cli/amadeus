import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createEventFactory, makeContext, type ContextOverrides } from "./__test__/builders.js";
import { ECHO_TEXT_WINDOW_MS } from "../pipeline/echo-text.js";
import { CONTINUE_REPLY_MS, DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduce } from "./reducer.js";
import type { Effect, ReducerEvent, SessionContext } from "./types.js";

// A false interruption: the capture after an INTERRUPT gives no user text, so the agent says the
// rest of its reply (docs/DESIGN.md section 7, G37).

const ev = createEventFactory();
const SENTENCES = [
  "Order 1042 has shipped.",
  "It should arrive tomorrow by 6 PM.",
  "Do you need more help?",
] as const;

function run(
  state: SessionContext,
  events: readonly ReducerEvent[],
): { state: SessionContext; effects: Effect[] } {
  const effects: Effect[] = [];
  for (const event of events) {
    const result = reduce(state, event, DEFAULT_SESSION_CONFIG);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

/** A reply of 3 sentences. Sentence 1 has 1000 ms of audio. The full reply has 5000 ms. */
function speaking(overrides: ContextOverrides = {}): SessionContext {
  return makeContext({
    state: "SPEAKING",
    activeTurnId: 2,
    activeTurnKind: "reply",
    nextTurnId: 3,
    speakableChars: SENTENCES.join(" ").length,
    sentences: SENTENCES.map((text, idx) => ({ idx, text })),
    sentence1AudioMs: 1000,
    replyAudioMsTotal: 5000,
    ...overrides,
  });
}

const interrupt = (playedMs: number, turnId = 2, at = 10_000): ReducerEvent => ({
  type: "INTERRUPT",
  at,
  turnId,
  playedMs,
  detectToStopMs: 5,
});

/** One speech in LISTENING: the confirm of the VAD, its end and the final. */
const speech = (at: number, turnId: number, text: string): ReducerEvent[] => [
  ev.vadSpeechConfirm({ at }),
  ev.vadEnd({ turnId, at: at + 900 }),
  ev.sttFinal({ turnId, text, at: at + 1000 }),
];

const ofType = <T extends Effect["type"]>(effects: readonly Effect[], type: T) =>
  effects.filter((e): e is Extract<Effect, { type: T }> => e.type === type);

describe("reducer continuation of a reply after a false interruption", () => {
  it("says the rest from the first sentence that the caller did not hear in full", () => {
    const { state, effects } = run(speaking(), [interrupt(1500), ...speech(10_160, 3, "")]);
    expect(state).toMatchObject({
      state: "THINKING",
      activeTurnId: 4,
      activeTurnKind: "reply",
      nextTurnId: 5,
      captureTurnId: null,
      continues: { turnId: 2, heardText: SENTENCES[0] },
      hasStopWithNoWords: true,
    });
    const next = { turnId: 4, reqGen: state.reqGen };
    expect(effects.slice(effects.findIndex((e) => e.type === "create_turn_abort"))).toEqual([
      { type: "create_turn_abort", ...next },
      {
        type: "queue_reply_sentences",
        ...next,
        continuesTurnId: 2,
        sentences: [SENTENCES[1], SENTENCES[2]],
      },
      { type: "stream_llm_tokens", ...next },
      { type: "flush_chunker", ...next },
    ]);
    expect(ofType(effects, "start_llm")).toEqual([]);
    expect(ofType(effects, "upsert_user_turn")).toEqual([]);
  });

  it.each([
    [0, [0, 1, 2]],
    [400, [0, 1, 2]],
    [1000, [1, 2]],
    [4999, [2]],
  ] as const)("after %i ms of the reply, says the sentences %j", (playedMs, expected) => {
    const { effects } = run(speaking(), [interrupt(playedMs), ...speech(10_160, 3, "")]);
    expect(ofType(effects, "queue_reply_sentences").map((e) => e.sentences)).toEqual([
      expected.map((idx) => SENTENCES[idx]),
    ]);
  });

  it("gives the heard text of a model ack to the continuation only when the caller heard all of it", () => {
    for (const [playedMs, heardText] of [
      [500, ""],
      [1500, "Let me check."],
      [2500, `Let me check. ${SENTENCES[0]}`],
    ] as const) {
      const ack = { ackSentForTurn: true, ackSource: "model", modelAckText: "Let me check." } as const;
      const { state } = run(speaking({ ...ack, ackAudioMs: 1000 }), [
        interrupt(playedMs),
        ...speech(10_160, 3, ""),
      ]);
      expect(state.continues, `${playedMs}`).toEqual({ turnId: 2, heardText });
    }
  });

  it("does not continue when the caller heard the full reply, or when the LLM text is not complete", () => {
    for (const [state, playedMs] of [
      [speaking(), 5000],
      [speaking({ speakableChars: 0 }), 1500],
    ] as const) {
      const result = run(state, [interrupt(playedMs), ...speech(10_160, 3, "")]);
      expect(result.state).toMatchObject({ state: "LISTENING", captureTurnId: null });
      expect(ofType(result.effects, "queue_reply_sentences")).toEqual([]);
    }
  });

  it("answers the caller when the capture has a text", () => {
    const { state, effects } = run(speaking(), [
      interrupt(1500),
      ...speech(10_160, 3, "What about my refund?"),
    ]);
    expect(state).toMatchObject({ state: "THINKING", activeTurnId: 3, continues: null });
    expect(ofType(effects, "start_llm")).toHaveLength(1);
    expect(ofType(effects, "queue_reply_sentences")).toEqual([]);
  });

  it("continues after a capture that started in the playback, and after an echo text", () => {
    const early = run(speaking(), [
      ev.vadSpeechConfirm({ at: 9_900 }),
      interrupt(1500),
      ev.vadEnd({ turnId: 3, at: 10_800 }),
      ev.sttFinal({ turnId: 3, text: "", at: 10_900 }),
    ]);
    expect(early.state).toMatchObject({ state: "THINKING", continues: { turnId: 2 } });

    const echo = run(speaking(), [
      interrupt(1500),
      ...speech(10_160, 3, "Order 1042 has shipped."),
    ]);
    expect(echo.state).toMatchObject({ state: "THINKING", continues: { turnId: 2 } });
    expect(ofType(echo.effects, "log").map((e) => e.event)).toEqual(
      expect.arrayContaining(["echo_text_discarded", "reply_continued"]),
    );
  });

  it("does not continue after a sound that starts more than 1500 ms after the INTERRUPT", () => {
    // 256 ms of the speech are before the confirm.
    for (const [confirmAt, expected] of [
      [11_756, "THINKING"],
      [11_757, "LISTENING"],
    ] as const) {
      const { state } = run(speaking(), [interrupt(1500), ...speech(confirmAt, 3, "")]);
      expect(state.state, `${confirmAt}`).toBe(expected);
    }
  });

  it("does not continue a reply that the caller heard to its end after a different reply was interrupted", () => {
    const { state } = run(speaking(), [
      interrupt(1500),
      ...speech(10_160, 3, "What about my refund?"),
    ]);
    const { state: end } = run(
      { ...state, state: "SPEAKING", sentences: [{ idx: 0, text: "It is on its way." }] },
      [
        { type: "PLAYBACK_DONE", at: 13_000, turnId: 3, playedMs: 1500, wsRttMs: 0 },
        ...speech(13_500, 4, ""),
      ],
    );
    expect(end).toMatchObject({ state: "LISTENING", activeTurnId: null });
  });

  it("continues a reply a maximum of 1 time", () => {
    const first = run(speaking(), [interrupt(1500), ...speech(10_160, 3, "")]);
    const continued: SessionContext = {
      ...first.state,
      state: "SPEAKING",
      sentences: [
        { idx: 0, text: SENTENCES[1] },
        { idx: 1, text: SENTENCES[2] },
      ],
      sentence1AudioMs: 2000,
      replyAudioMsTotal: 4000,
    };
    const second = run(continued, [interrupt(500, 4, 12_000), ...speech(12_160, 5, "")]);
    expect(second.state).toMatchObject({ state: "LISTENING", continues: null });
    expect(ofType(second.effects, "queue_reply_sentences")).toEqual([]);
    expect(ofType(second.effects, "commit_agent_turn")).toMatchObject([
      { turnId: 4, continues: { turnId: 2, heardText: SENTENCES[0] }, interrupted: true },
    ]);
  });

  it("listens to a caller who speaks before the audio of the rest starts", () => {
    const first = run(speaking(), [interrupt(1500), ...speech(10_160, 3, "")]);
    const { state, effects } = run(first.state, speech(11_300, 4, "Stop."));
    expect(state).toMatchObject({ state: "THINKING", turnUserText: "Stop.", continues: null });
    expect(ofType(effects, "abort_turn")).toHaveLength(1);
  });

  it("gives commit_agent_turn the interrupted turn at the end of the playback", () => {
    const first = run(speaking(), [interrupt(1500), ...speech(10_160, 3, "")]);
    const { effects } = run(
      { ...first.state, state: "SPEAKING", sentences: [{ idx: 0, text: SENTENCES[1] }] },
      [{ type: "PLAYBACK_DONE", at: 14_000, turnId: 4, playedMs: 2000, wsRttMs: 0 }],
    );
    expect(ofType(effects, "commit_agent_turn")).toMatchObject([
      { turnId: 4, continues: { turnId: 2, heardText: SENTENCES[0] }, text: SENTENCES[1], interrupted: false },
    ]);
  });
  describe("when the server VAD finds no speech after the INTERRUPT", () => {
    const fire = (state: SessionContext, at = 12_000): ReducerEvent => ({
      type: "TIMEOUT",
      key: "continue_reply",
      gen: state.timerGen.continue_reply,
      at,
    });
    const timers = (effects: readonly Effect[]) =>
      effects.filter(
        (e) =>
          (e.type === "schedule_timeout" || e.type === "cancel_timeout") &&
          e.key === "continue_reply",
      );

    it("starts a timer that is longer than the time in which a capture can still open for the INTERRUPT", () => {
      const { state, effects } = run(speaking(), [interrupt(1500)]);
      expect(state).toMatchObject({ state: "LISTENING", continueReplyPending: true });
      expect(timers(effects)).toEqual([
        { type: "schedule_timeout", key: "continue_reply", delayMs: CONTINUE_REPLY_MS, gen: 1 },
      ]);
      // 256 ms: the VAD confirms a speech this time after its start.
      expect(CONTINUE_REPLY_MS).toBeGreaterThan(ECHO_TEXT_WINDOW_MS + 256);
    });

    it("says the rest of the reply at the timeout, with no LLM request and no user turn", () => {
      const stopped = run(speaking(), [interrupt(1500)]);
      const { state, effects } = run(stopped.state, [fire(stopped.state)]);
      expect(state).toMatchObject({
        state: "THINKING",
        activeTurnId: 3,
        activeTurnKind: "reply",
        nextTurnId: 4,
        continueReplyPending: false,
        continues: { turnId: 2, heardText: SENTENCES[0] },
      });
      expect(ofType(effects, "queue_reply_sentences")).toEqual([
        {
          type: "queue_reply_sentences",
          turnId: 3,
          reqGen: state.reqGen,
          continuesTurnId: 2,
          sentences: [SENTENCES[1], SENTENCES[2]],
        },
      ]);
      expect(ofType(effects, "start_llm")).toEqual([]);
      expect(ofType(effects, "upsert_user_turn")).toEqual([]);
      expect(timers(effects)).toEqual([]);
    });

    it("starts the timer when an empty capture of the playback ended before the INTERRUPT", () => {
      const { state } = run(speaking(), [
        ev.vadSpeechConfirm({ at: 9_000 }),
        ev.vadEnd({ turnId: 3, at: 9_500 }),
        ev.sttFinal({ turnId: 3, text: "", at: 9_600 }),
        interrupt(1500),
      ]);
      expect(state).toMatchObject({ captureTurnId: null, continueReplyPending: true });
    });

    it("cancels the timer when the caller speaks, and a late timeout never brings the old reply back", () => {
      const stopped = run(speaking(), [interrupt(1500)]);
      const late = fire(stopped.state);
      const heard = run(stopped.state, [ev.vadSpeechConfirm({ at: 11_900 })]);
      expect(heard.state.continueReplyPending).toBe(false);
      expect(timers(heard.effects)).toEqual([
        { type: "cancel_timeout", key: "continue_reply", gen: 1 },
      ]);
      const during = run(heard.state, [late]);
      expect(during.state).toEqual(heard.state);

      const answered = run(during.state, [
        ev.vadEnd({ turnId: 3, at: 12_500 }),
        ev.sttFinal({ turnId: 3, text: "What about my refund?", at: 12_600 }),
        late,
      ]);
      expect(answered.state).toMatchObject({ state: "THINKING", activeTurnId: 3, continues: null });
      expect(ofType(answered.effects, "queue_reply_sentences")).toEqual([]);
    });

    it("starts the timer again after a sound with no text that started too late for an immediate continuation", () => {
      const stopped = run(speaking(), [interrupt(1500)]);
      // The sound starts 1600 ms after the INTERRUPT, and the VAD confirms it before the timeout.
      const { state, effects } = run(stopped.state, speech(11_856, 3, ""));
      expect(state).toMatchObject({ state: "LISTENING", captureTurnId: null, continueReplyPending: true });
      expect(timers(effects)).toEqual([
        { type: "cancel_timeout", key: "continue_reply", gen: 1 },
        { type: "schedule_timeout", key: "continue_reply", delayMs: CONTINUE_REPLY_MS, gen: 2 },
      ]);
      const continued = run(state, [fire(state, 14_856)]);
      expect(continued.state).toMatchObject({ state: "THINKING", continues: { turnId: 2 } });
    });

    it("removes the rest of the old reply at a new user turn", () => {
      const { state } = run(speaking(), [interrupt(1500), ...speech(10_160, 3, "What about my refund?")]);
      expect(state.lastAgentAudio).toEqual({ text: SENTENCES[0] + " It...", endedAt: 10_000 });
    });

    it("does not start the timer while a capture is open", () => {
      const { effects } = run(speaking(), [ev.vadSpeechConfirm({ at: 9_900 }), interrupt(1500)]);
      expect(timers(effects)).toEqual([]);
    });

    it("does not start the timer for a reply with no rest, a clip or an interrupted continuation", () => {
      for (const [state, playedMs] of [
        [speaking(), 5000],
        [speaking({ speakableChars: 0 }), 1500],
        [speaking({ activeTurnKind: "clip" }), 100],
        [speaking({ continues: { turnId: 1, heardText: "" } }), 1500],
      ] as const) {
        const result = run(state, [interrupt(playedMs)]);
        expect(result.state).toMatchObject({ state: "LISTENING", continueReplyPending: false });
        expect(timers(result.effects)).toEqual([]);
      }
    });

    it("never says the old reply after a user turn, in random sequences after the INTERRUPT", () => {
      const counts = { continued: 0, answered: 0 };
      const step = fc.record({
        kind: fc.constantFrom("confirm", "end", "text", "empty", "timeout", "sttTimeout"),
        delayMs: fc.integer({ min: 0, max: 2500 }),
      });
      fc.assert(
        fc.property(fc.array(step, { minLength: 1, maxLength: 12 }), (steps) => {
          let { state } = run(speaking(), [interrupt(1500)]);
          const timeout = fire(state);
          let at = 10_000;
          let isAnswered = false;
          let continued = 0;
          for (const { kind, delayMs } of steps) {
            at += delayMs;
            const turnId = state.captureTurnId ?? 99;
            const result = run(state, [
              {
                confirm: ev.vadSpeechConfirm({ at }),
                end: ev.vadEnd({ turnId, at }),
                text: ev.sttFinal({ turnId, at, text: "What about my refund?" }),
                empty: ev.sttFinal({ turnId, at, text: "" }),
                timeout: { ...timeout, at },
                sttTimeout: {
                  type: "TIMEOUT",
                  key: "stt_final",
                  turnId,
                  gen: state.timerGen.stt_final,
                  at,
                } as const,
              }[kind],
            ]);
            state = result.state;
            const isContinued = ofType(result.effects, "queue_reply_sentences").length > 0;
            expect(isContinued && isAnswered).toBe(false);
            continued += isContinued ? 1 : 0;
            isAnswered ||= ofType(result.effects, "start_llm").length > 0;
          }
          expect(continued).toBeLessThanOrEqual(1);
          counts.continued += continued;
          counts.answered += isAnswered ? 1 : 0;
        }),
        { seed: 20261229, numRuns: 1000 },
      );
      expect(counts.continued).toBeGreaterThan(100);
      expect(counts.answered).toBeGreaterThan(100);
    });

    it("cancels the timer at the end of the call", () => {
      const { state, effects } = run(speaking(), [interrupt(1500), { type: "END_CALL", at: 10_500 }]);
      expect(state).toMatchObject({ state: "ENDED", continueReplyPending: false });
      expect(timers(effects).map((e) => e.type)).toEqual(["schedule_timeout", "cancel_timeout"]);
    });
  });
});
