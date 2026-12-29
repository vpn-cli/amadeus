import { describe, expect, it } from "vitest";
import { createEventFactory, makeContext, type ContextOverrides } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduce } from "./reducer.js";
import type { Effect, ReducerEvent, SessionContext } from "./types.js";

// The text guard: a user final that is the echo of the agent gives no turn (docs/DESIGN.md section 7, G36).

const ev = createEventFactory();
const REPLY = "I don't have that information.";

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

function speaking(overrides: ContextOverrides = {}): SessionContext {
  return makeContext({
    state: "SPEAKING",
    activeTurnId: 2,
    activeTurnKind: "reply",
    nextTurnId: 3,
    sentences: [{ idx: 0, text: REPLY }],
    ...overrides,
  });
}

const playbackDone = (at: number, turnId = 2): ReducerEvent => ({
  type: "PLAYBACK_DONE",
  at,
  turnId,
  playedMs: 1500,
  wsRttMs: 0,
});

/** One speech of the caller in LISTENING: the confirm of the VAD, its end and the final. */
const speech = (at: number, turnId: number, text: string): ReducerEvent[] => [
  ev.vadSpeechConfirm({ at }),
  ev.sttPartial({ turnId, text, at: at + 100 }),
  ev.vadEnd({ turnId, at: at + 900 }),
  ev.sttFinal({ turnId, text, at: at + 1000 }),
];

const types = (effects: readonly Effect[]): string[] => effects.map((e) => e.type);
const logs = (effects: readonly Effect[]): string[] =>
  effects.flatMap((e) => (e.type === "log" ? [e.event] : []));

describe("reducer text guard for the echo of the agent", () => {
  it("drops an echo final after the reply, removes its partial and stays in LISTENING", () => {
    const { state, effects } = run(speaking(), [
      playbackDone(10_000),
      ...speech(10_800, 3, "I have no information."),
    ]);
    expect(state).toMatchObject({ state: "LISTENING", captureTurnId: null, captureOrigin: null });
    expect(types(effects)).not.toContain("start_llm");
    expect(types(effects)).not.toContain("upsert_user_turn");
    expect(logs(effects)).toContain("echo_text_discarded");
    expect(effects.filter((e) => e.type === "send_transcript_partial").at(-1)).toEqual({
      type: "send_transcript_partial",
      turnId: 3,
      text: "",
    });
  });

  it("starts a turn for the same words when the speech starts later than the window", () => {
    // 256 ms of the speech are before the confirm: a confirm at 11_756 is a start at 11_500.
    for (const [confirmAt, expected] of [
      [11_756, "LISTENING"],
      [11_757, "THINKING"],
    ] as const) {
      const { state } = run(speaking(), [
        playbackDone(10_000),
        ...speech(confirmAt, 3, "I have no information."),
      ]);
      expect(state.state, `${confirmAt}`).toBe(expected);
    }
  });

  it("uses the start of the speech that the VAD gives, for a slow confirm", () => {
    for (const [onsetMs, expected] of [
      [480, "LISTENING"],
      [256, "THINKING"],
    ] as const) {
      const [confirm, ...rest] = speech(11_880, 3, "I have no information.");
      const { state } = run(speaking(), [
        playbackDone(10_000),
        { ...confirm, onsetMs } as ReducerEvent,
        ...rest,
      ]);
      expect(state.state, `${onsetMs}`).toBe(expected);
    }
  });

  describe("after a question for a confirmation", () => {
    const QUESTION = "You want to cancel order 451289. Say yes to confirm.";
    const asked = () => speaking({ sentences: [{ idx: 0, text: QUESTION }] });

    it("gives the words of the caller after an echo, and marks them as no proof of a yes", () => {
      const { state, effects } = run(asked(), [
        playbackDone(10_000),
        ...speech(10_400, 3, "Say yes to the Yes."),
      ]);
      expect(state).toMatchObject({ state: "THINKING", turnUserText: "Yes.", turnMayBeEcho: true });
      expect(state.hasEchoText).toBe(true);
      expect(logs(effects)).toContain("echo_text_removed");
      expect(effects).toContainEqual({ type: "upsert_user_turn", turnId: 3, text: "Yes." });
    });

    it("gives the yes of the caller also after an echo with no error", () => {
      const { state } = run(asked(), [
        playbackDone(10_000),
        ...speech(10_400, 3, "Say yes to confirm. Yes."),
      ]);
      expect(state).toMatchObject({ state: "THINKING", turnUserText: "Yes.", turnMayBeEcho: true });
    });

    it("marks a yes that starts at the time of the echo of the word, and no later yes", () => {
      // 256 ms of the speech are before the confirm: a confirm at 10_786 is a start at 10_530.
      for (const [confirmAt, hasEchoText, expected] of [
        [10_786, false, true],
        [10_787, false, false],
        [11_286, true, true],
        [11_287, true, false],
      ] as const) {
        const { state } = run({ ...asked(), hasEchoText }, [
          playbackDone(10_000),
          ...speech(confirmAt, 3, "Yes."),
        ]);
        expect(state, `${confirmAt}`).toMatchObject({
          state: "THINKING",
          turnUserText: "Yes.",
          turnMayBeEcho: expected,
        });
      }
    });

    it("marks a yes that starts during the agent audio", () => {
      const { state } = run(asked(), [
        ev.vadSpeechConfirm({ at: 9_500 }),
        playbackDone(10_000),
        ev.voicedAfterRef({ captureTurnId: 3, voicedAfterMs: 300, at: 10_300 }),
        ev.vadEnd({ turnId: 3, at: 11_000 }),
        ev.sttFinal({ turnId: 3, text: "Yes.", at: 11_100 }),
      ]);
      expect(state).toMatchObject({ state: "THINKING", turnUserText: "Yes.", turnMayBeEcho: true });
    });

    it("keeps the mark when the caller speaks again in THINKING, and removes it for the next turn", () => {
      const first = run(asked(), [playbackDone(10_000), ...speech(10_300, 3, "Yes.")]);
      const merged = run(first.state, speech(11_600, 3, "Please."));
      expect(merged.state).toMatchObject({ turnUserText: "Yes. Please.", turnMayBeEcho: true });

      const next = run(
        makeContext({ state: "LISTENING", nextTurnId: 5, turnMayBeEcho: true }),
        speech(20_000, 5, "Yes."),
      );
      expect(next.state).toMatchObject({ turnUserText: "Yes.", turnMayBeEcho: false });
    });
  });

  it("keeps a short answer of the caller, and drops the echo of a short reply", () => {
    const after = (reply: string, at: number, text: string) =>
      run(speaking({ sentences: [{ idx: 0, text: reply }] }), [
        playbackDone(10_000),
        ...speech(at, 3, text),
      ]).state.state;
    expect(after("Understood.", 10_900, "Understood.")).toBe("LISTENING");
    expect(after("Understood.", 12_000, "Understood.")).toBe("THINKING");
    expect(after("Understood.", 10_400, "Stop.")).toBe("THINKING");
    expect(after("Order 1042 is in transit with BlueDart.", 10_400, "Has it.")).toBe("THINKING");
  });

  it("starts a turn for different words directly after the reply", () => {
    const { state, effects } = run(speaking(), [
      playbackDone(10_000),
      ...speech(10_300, 3, "What information do you have?"),
    ]);
    expect(state).toMatchObject({ state: "THINKING", activeTurnId: 3 });
    expect(logs(effects)).not.toContain("echo_text_discarded");
  });

  it("drops an echo that started in the playback and goes on after it", () => {
    const { state, effects } = run(speaking(), [
      ev.vadSpeechConfirm({ at: 9_500 }),
      playbackDone(10_000),
      ev.voicedAfterRef({ captureTurnId: 3, voicedAfterMs: 300, at: 10_300 }),
      ev.vadEnd({ turnId: 3, at: 11_000 }),
      ev.sttFinal({ turnId: 3, text: "I have no information.", at: 11_100 }),
    ]);
    expect(state).toMatchObject({ state: "LISTENING", captureTurnId: null });
    expect(logs(effects)).toContain("echo_text_discarded");
    expect(types(effects)).not.toContain("start_llm");
  });

  it("drops a held echo final at an INTERRUPT and keeps a held final of the caller", () => {
    const interrupted = (heldFinalText: string) =>
      run(
        speaking({
          captureTurnId: 3,
          captureOrigin: "playback",
          nextTurnId: 4,
          heldFinalText,
          sentence1AudioMs: 1500,
          replyAudioMsTotal: 1500,
        }),
        [{ type: "INTERRUPT", at: 10_000, turnId: 2, playedMs: 1500, detectToStopMs: 5 }],
      );
    const echo = interrupted("I have no information.");
    expect(echo.state).toMatchObject({ state: "LISTENING", captureTurnId: null, heldFinalText: "" });
    expect(types(echo.effects)).toContain("commit_agent_turn");
    expect(types(echo.effects)).not.toContain("start_llm");

    const caller = interrupted("What about my refund?");
    expect(caller.state).toMatchObject({ state: "THINKING", activeTurnId: 3 });
  });

  describe("with an answer word that the STT wrote for the first word of the echo", () => {
    const SHIPS = "Your order ships from the warehouse within one working day.";
    const afterReply = (state: ContextOverrides, text: string, confirmAt = 9_500) =>
      run(speaking({ sentences: [{ idx: 0, text: SHIPS }], ...state }), [
        ev.vadSpeechConfirm({ at: confirmAt }),
        playbackDone(10_000),
        ev.voicedAfterRef({ captureTurnId: 3, voicedAfterMs: 300, at: 10_300 }),
        ev.vadEnd({ turnId: 3, at: 11_000 }),
        ev.sttFinal({ turnId: 3, text, at: 11_100 }),
      ]);
    const HEARD = "No order sheets from the warehouse within 1";

    it("drops it in a call with a known echo", () => {
      for (const known of [{ hasEchoText: true }, { hasStopWithNoWords: true }]) {
        const { state, effects } = afterReply(known, HEARD);
        expect(state).toMatchObject({ state: "LISTENING", captureTurnId: null, hasEchoText: true });
        expect(logs(effects)).toContain("echo_text_discarded");
        expect(types(effects)).not.toContain("start_llm");
      }
    });

    it("starts a turn for it in a call with no echo", () => {
      const { state } = afterReply({}, HEARD);
      expect(state).toMatchObject({ state: "THINKING", turnUserText: HEARD });
    });

    it("keeps a no of the caller in a call with a known echo", () => {
      for (const text of ["No.", "No, 1042.", "No, do not cancel it."]) {
        const { state } = afterReply({ hasEchoText: true, hasStopWithNoWords: true }, text);
        expect(state, text).toMatchObject({ state: "THINKING", turnUserText: text });
      }
    });
  });

  it("drops an echo text of the stt_final timeout", () => {
    const partial = run(speaking(), [
      playbackDone(10_000),
      ev.vadSpeechConfirm({ at: 10_600 }),
      ev.sttPartial({ turnId: 3, text: "I have no information", at: 10_900 }),
      ev.vadEnd({ turnId: 3, at: 11_500 }),
    ]);
    const { state, effects } = run(partial.state, [
      {
        type: "TIMEOUT",
        at: 12_500,
        key: "stt_final",
        turnId: 3,
        gen: partial.state.timerGen.stt_final,
      },
    ]);
    expect(state).toMatchObject({ state: "LISTENING", captureTurnId: null });
    expect(logs(effects)).toContain("echo_text_discarded");
  });

  describe("after the goodbye clip", () => {
    const goodbye = () =>
      run(makeContext({ state: "LISTENING", nextTurnId: 5 }), speech(9_000, 5, "Bye."));

    it("drops the echo 'Bye.' of the clip, and the call still ends after the close grace", () => {
      const clip = goodbye();
      expect(clip.state).toMatchObject({ state: "SPEAKING", activeTurnId: 6 });
      const { state, effects } = run(clip.state, [
        playbackDone(11_000, 6),
        ...speech(11_500, 7, "Bye."),
      ]);
      expect(state).toMatchObject({
        state: "LISTENING",
        captureTurnId: null,
        closeRequested: true,
        closeGracePending: true,
      });
      expect(types(effects)).not.toContain("send_clip");
    });

    it("ends the call at a second 'Bye.' when the first one interrupted a reply", () => {
      const clip = run(speaking({ captureTurnId: 3, captureOrigin: "playback", nextTurnId: 4, heldFinalText: "Bye." }), [
        { type: "INTERRUPT", at: 9_000, turnId: 2, playedMs: 500, detectToStopMs: 5 },
      ]);
      expect(clip.state).toMatchObject({ state: "SPEAKING", activeTurnId: 4, closeAfterPlayback: false });
      const second = run(clip.state, [playbackDone(10_000, 4), ...speech(10_700, 5, "Bye.")]);
      expect(second.state).toMatchObject({ state: "SPEAKING", closeAfterPlayback: true });
      const twice = run(clip.state, [playbackDone(10_000, 4), ...speech(10_700, 5, "Bye. Bye.")]);
      expect(twice.state).toMatchObject({ state: "SPEAKING", closeAfterPlayback: true });

      // The echo of the clip starts during the clip. It gives no second clip.
      const echo = run(clip.state, [
        ev.vadSpeechConfirm({ at: 9_900 }),
        playbackDone(10_000, 4),
        ev.voicedAfterRef({ captureTurnId: 5, voicedAfterMs: 300, at: 10_300 }),
        ev.vadEnd({ turnId: 5, at: 11_000 }),
        ev.sttFinal({ turnId: 5, text: "Goodbye.", at: 11_100 }),
      ]);
      expect(echo.state).toMatchObject({ state: "LISTENING", captureTurnId: null });
      expect(types(echo.effects)).not.toContain("send_clip");
    });

    it("keeps a request of the caller and a later 'Bye.'", () => {
      const clip = goodbye();
      const request = run(clip.state, [
        playbackDone(11_000, 6),
        ...speech(11_500, 7, "Wait, cancel my order."),
      ]);
      expect(request.state.state).toBe("THINKING");
      const later = run(clip.state, [playbackDone(11_000, 6), ...speech(12_800, 7, "Bye.")]);
      expect(types(later.effects)).toContain("send_clip");
    });
  });

  it("does not use the text of a reply after a fallback clip played", () => {
    const { state } = run(
      speaking({
        activeTurnId: 4,
        activeTurnKind: "clip",
        nextTurnId: 5,
        sentences: [],
        lastAgentAudio: null,
      }),
      [playbackDone(10_000, 4), ...speech(10_600, 5, "I have no information.")],
    );
    expect(state.state).toBe("THINKING");
  });
});
