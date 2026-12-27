// Rule G32 through the real SessionRuntime, with virtual time:
// - G4: speech that starts 950 ms after the goodbye is confirmed about 1226 ms after it, so a
//   1000 ms grace ends the call first, and the 1500 ms default grace keeps the call open.
// - G2: a noise capture with an empty final in the grace starts close_grace again, and the call ends.
// - R2 and F3: a question in the goodbye clip with no INTERRUPT is a held final with no proof of user speech.
//   It gets no answer, and it is no clear proof of the end, so the call stays open (the silence timer applies).
//   With an INTERRUPT of the clip, the question gets an answer, and the call stays open.
// - P1: the same question with a slow STT final (after playback_done) gets no answer, and the call stays open.
// - C2: a test that says "gets an answer" also finds the scripted LLM reply in the sent agent_text events,
//   so a fallback clip with no LLM text cannot pass it.
import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter, type VadLabel } from "../adapters/fakes/fake-vad.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { VirtualClock } from "./clock.js";
import { SessionRuntime, type SessionTransport } from "./session-runtime.js";
import { VirtualTimerScheduler } from "./timers.js";
import { InMemoryTurnStore } from "./turn-store.js";

function createTestLogger(): FastifyBaseLogger {
  const noop = (): void => {};
  const make = (): FastifyBaseLogger =>
    ({
      level: "silent",
      debug: noop,
      info: noop,
      warn: noop,
      error: noop,
      fatal: noop,
      trace: noop,
      silent: noop,
      child: () => make(),
    }) as unknown as FastifyBaseLogger;
  return make();
}

async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

/** The client sends playback_done of the goodbye clip at this virtual time. */
const PLAYBACK_DONE_AT = 2000;

/** The scripted LLM reply. A turn that gets an answer sends this text in agent_text events. */
const ANSWER = "Order 1042 arrives tomorrow.";

interface CallResult {
  readonly callEndedAt: number | null;
  readonly callEnded: readonly ServerJsonEvent[];
  readonly llmUserTexts: readonly string[];
  /** The text of each agent_text event that the server sent. */
  readonly agentTexts: readonly string[];
  readonly userTurns: readonly string[];
  readonly closed: boolean;
}

/** "Bye." at 100-300 ms gets the goodbye clip; a second label follows. */
async function runGoodbyeCall(
  closeGraceMs: number,
  second: {
    readonly label: VadLabel;
    readonly text: string;
    /** If set, the client interrupts the goodbye clip at this virtual time and sends no playback_done. */
    readonly interruptAt?: number;
    /** The STT latency of the second final, from stt_finalize (default 5 ms). */
    readonly sttLatencyMs?: number;
  },
): Promise<CallResult> {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const sentJson: ServerJsonEvent[] = [];
  let callEndedAt: number | null = null;
  const transport: SessionTransport = {
    sendJson: (e) => {
      if (e.type === "call_ended") callEndedAt = clock.now();
      sentJson.push(e);
    },
    sendBinary: () => {},
    close: () => {},
    ping: () => {},
    getBufferedAmount: () => 0,
  };
  const config = { ...DEFAULT_SESSION_CONFIG, closeGraceMs, llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!] };
  const turnStore = new InMemoryTurnStore();
  const llm = new FakeLlmAdapter({
    scheduler,
    responses: [{ kind: "reply", text: ANSWER, latencyMs: 5 }],
  });
  const rt = new SessionRuntime({
    sessionId: "sess-goodbye-grace",
    config,
    clock,
    scheduler,
    logger: createTestLogger(),
    vadAdapter: new FakeVadAdapter({
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "bye" }, second.label],
    }),
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: [
        { text: "Bye.", latencyMs: 5 },
        { text: second.text, latencyMs: second.sttLatencyMs ?? 5 },
      ],
    }),
    llmAdapters: [llm],
    ttsAdapter: new FakeTtsAdapter({ scheduler, turns: [{ durationMs: 300, firstAudioLatencyMs: 20 }] }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport,
  });

  rt.startSession("UTC", 1);
  await flushMicrotasks();

  const frame = new Uint8Array(640);
  let clipTurnId: number | null = null;
  let playbackDoneSent = false;
  let interruptSent = false;
  // 20 ms frames for 7 s.
  for (let seq = 0; seq < 350; seq += 1) {
    scheduler.advanceBy(20);
    rt.handleMicFrame(frame);
    await flushMicrotasks();
    if (clipTurnId === null) {
      const start = sentJson.find((e) => e.type === "audio_start" && e.kind === "clip");
      if (start !== undefined && start.type === "audio_start") {
        clipTurnId = start.turn_id;
      }
    }
    if (
      second.interruptAt !== undefined &&
      clipTurnId !== null &&
      !interruptSent &&
      clock.now() >= second.interruptAt
    ) {
      expect(rt.state.state).toBe("SPEAKING");
      rt.handleInterrupt(clipTurnId, 300, 40);
      interruptSent = true;
      await flushMicrotasks();
    }
    if (
      clipTurnId !== null &&
      !interruptSent &&
      !playbackDoneSent &&
      clock.now() >= PLAYBACK_DONE_AT &&
      sentJson.some((e) => e.type === "agent_audio_end" && e.turn_id === clipTurnId)
    ) {
      expect(clock.now()).toBe(PLAYBACK_DONE_AT);
      rt.handlePlaybackDone(clipTurnId, 777);
      playbackDoneSent = true;
      await flushMicrotasks();
      expect(rt.state.state).toBe("LISTENING");
    }
  }
  for (let i = 0; i < 100; i += 1) {
    scheduler.advanceBy(10);
    await flushMicrotasks();
  }
  if (second.interruptAt === undefined) {
    expect(playbackDoneSent).toBe(true);
  } else {
    expect(interruptSent).toBe(true);
    expect(playbackDoneSent).toBe(false);
  }

  const result: CallResult = {
    callEndedAt,
    callEnded: sentJson.filter((e) => e.type === "call_ended"),
    llmUserTexts: llm.recordedCalls.map((call) => {
      const last = call.messages.at(-1);
      return last !== undefined && last.role === "user" && typeof last.content === "string" ? last.content : "";
    }),
    agentTexts: sentJson.flatMap((e) => (e.type === "agent_text" ? [e.text] : [])),
    userTurns: turnStore.turns.filter((t) => t.role === "user").map((t) => t.text),
    closed: rt.isClosed,
  };
  rt.close();
  return result;
}

describe("close grace through the session runtime (G32)", () => {
  const lateSpeech = {
    label: { index: 2, startMs: PLAYBACK_DONE_AT + 950, endMs: PLAYBACK_DONE_AT + 1500, text: "order" },
    text: "Where is order 1042?",
  };

  it("G4: speech that starts 950 ms into the default 1500 ms grace keeps the call open and gets an answer", async () => {
    expect(DEFAULT_SESSION_CONFIG.closeGraceMs).toBe(1500);
    const result = await runGoodbyeCall(DEFAULT_SESSION_CONFIG.closeGraceMs, lateSpeech);
    expect(result.callEnded).toEqual([]);
    expect(result.closed).toBe(false);
    expect(result.userTurns).toEqual(["Bye.", "Where is order 1042?"]);
    expect(result.llmUserTexts).toEqual(["Where is order 1042?"]);
    expect(result.agentTexts.join(" ")).toContain(ANSWER);
  });

  it("G4 control: with a 1000 ms grace, the same speech is confirmed too late and the call ends first", async () => {
    const result = await runGoodbyeCall(1000, lateSpeech);
    expect(result.callEnded).toEqual([{ type: "call_ended", reason: "user_end_call" }]);
    expect(result.callEndedAt).toBe(PLAYBACK_DONE_AT + 1000);
    expect(result.closed).toBe(true);
    expect(result.userTurns).toEqual(["Bye."]);
    expect(result.llmUserTexts).toEqual([]);
    expect(result.agentTexts).toEqual([]);
  });

  it("G2: a noise capture with an empty final in the grace starts close_grace again, and the call ends", async () => {
    const result = await runGoodbyeCall(DEFAULT_SESSION_CONFIG.closeGraceMs, {
      label: { index: 2, startMs: PLAYBACK_DONE_AT + 300, endMs: PLAYBACK_DONE_AT + 500, text: "noise" },
      text: "",
    });
    expect(result.callEnded).toEqual([{ type: "call_ended", reason: "user_end_call" }]);
    expect(result.closed).toBe(true);
    // The first grace would end at 3500 ms. The capture cancels it, and the new grace starts at its empty final.
    expect(result.callEndedAt).not.toBeNull();
    expect(result.callEndedAt!).toBeGreaterThan(PLAYBACK_DONE_AT + DEFAULT_SESSION_CONFIG.closeGraceMs);
    expect(result.callEndedAt!).toBeLessThan(PLAYBACK_DONE_AT + 500 + DEFAULT_SESSION_CONFIG.sttFinalMs + DEFAULT_SESSION_CONFIG.closeGraceMs + 1000);
    expect(result.userTurns).toEqual(["Bye."]);
    expect(result.llmUserTexts).toEqual([]);
    expect(result.agentTexts).toEqual([]);
  });

  const question = "Wait, where is my order";
  // VAD_END comes about 576 ms after the end of speech, so the final arrives before playback_done at 2000 ms.
  const questionInClip = { index: 2, startMs: 1000, endMs: 1300, text: "order" } as const;

  it("F3: a question in the goodbye clip with no INTERRUPT has no proof of user speech; it gets no answer, and the call stays open", async () => {
    const result = await runGoodbyeCall(DEFAULT_SESSION_CONFIG.closeGraceMs, { label: questionInClip, text: question });
    // The run goes on for 6 s after playback_done, which is more than the 1500 ms grace.
    expect(result.callEnded).toEqual([]);
    expect(result.callEndedAt).toBeNull();
    expect(result.closed).toBe(false);
    expect(result.userTurns).toEqual(["Bye."]);
    expect(result.llmUserTexts).toEqual([]);
    expect(result.agentTexts).toEqual([]);
  });

  it("P1: the same question with a slow STT final after playback_done gets no answer, and the call stays open", async () => {
    // VAD_END comes at about 1876 ms, so a 400 ms STT latency gives the final after playback_done at 2000 ms.
    const result = await runGoodbyeCall(DEFAULT_SESSION_CONFIG.closeGraceMs, {
      label: questionInClip,
      text: question,
      sttLatencyMs: 400,
    });
    expect(result.callEnded).toEqual([]);
    expect(result.callEndedAt).toBeNull();
    expect(result.closed).toBe(false);
    expect(result.userTurns).toEqual(["Bye."]);
    expect(result.llmUserTexts).toEqual([]);
    expect(result.agentTexts).toEqual([]);
  });

  it("R2: the same question with an INTERRUPT of the goodbye clip gets an answer, and the call stays open", async () => {
    const result = await runGoodbyeCall(DEFAULT_SESSION_CONFIG.closeGraceMs, {
      label: questionInClip,
      text: question,
      interruptAt: 1300,
    });
    expect(result.callEnded).toEqual([]);
    expect(result.closed).toBe(false);
    expect(result.userTurns).toEqual(["Bye.", question]);
    expect(result.llmUserTexts).toEqual([question]);
    expect(result.agentTexts.join(" ")).toContain(ANSWER);
  });
});
