// Locked test of the verifier (run 20261227-0135-promptfix, subtask S2).
// Changed for rule G32 (Vipin approved "fix both" on 2026-12-27): the call ends after a grace that follows the clip.
// A goodbye-only turn through the real SessionRuntime: the goodbye clip plays, no LLM request
// is sent, the call ends with user_end_call one grace after the clip, and later speech gets no LLM request.
import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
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

describe("goodbye reply through the session runtime (G30, G32)", () => {
  it("plays the goodbye clip with no LLM request, ends the call one grace after the clip, and does not answer later speech", async () => {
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
    const config = { ...DEFAULT_SESSION_CONFIG, llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!] };
    const turnStore = new InMemoryTurnStore();
    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [{ kind: "reply", text: "Your order 1042 is on the way.", latencyMs: 5 }],
    });
    const rt = new SessionRuntime({
      sessionId: "sess-goodbye-reply",
      config,
      clock,
      scheduler,
      logger: createTestLogger(),
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 100, endMs: 300, text: "bye" },
          { index: 2, startMs: 4000, endMs: 4200, text: "order" },
        ],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [
          { text: "Bye.", latencyMs: 5 },
          { text: "Where is order 1042?", latencyMs: 5 },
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
    let llmCallsAtGoodbye = -1;
    let stateAfterPlayback: string | null = null;
    let playbackDoneAt: number | null = null;
    // 20 ms frames for 7 s: utterance 1 ("Bye.") at 100-300 ms, utterance 2 at 4000-4200 ms.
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
        clipTurnId !== null &&
        stateAfterPlayback === null &&
        sentJson.some((e) => e.type === "agent_audio_end" && e.turn_id === clipTurnId)
      ) {
        llmCallsAtGoodbye = llm.recordedCalls.length;
        playbackDoneAt = clock.now();
        rt.handlePlaybackDone(clipTurnId, 777);
        await flushMicrotasks();
        stateAfterPlayback = rt.state.state;
      }
    }
    for (let i = 0; i < 200; i += 1) {
      scheduler.advanceBy(10);
      await flushMicrotasks();
    }

    expect(clipTurnId).not.toBeNull();
    expect(llmCallsAtGoodbye).toBe(0);
    expect(sentJson.filter((e) => e.type === "audio_start" && e.kind === "clip")).toHaveLength(1);
    expect(
      sentJson.filter((e) => e.type === "agent_audio_end" && e.turn_id === clipTurnId),
    ).toEqual([{ type: "agent_audio_end", turn_id: clipTurnId, total_bytes: config.clips.goodbye.bytes }]);
    expect(stateAfterPlayback).toBe("LISTENING");
    expect(sentJson.filter((e) => e.type === "call_ended")).toEqual([{ type: "call_ended", reason: "user_end_call" }]);
    expect(playbackDoneAt).not.toBeNull();
    expect(playbackDoneAt!).toBeLessThan(4000 - config.goodbyeCloseGraceMs);
    expect(callEndedAt).toBe(playbackDoneAt! + config.goodbyeCloseGraceMs);
    expect(sentJson.filter((e) => e.type === "state").map((e) => (e.type === "state" ? e.state : null))).toEqual([
      "LISTENING",
      "SPEAKING",
      "LISTENING",
      "ENDED",
    ]);
    expect(rt.isClosed).toBe(true);
    const clipTurns = turnStore.turns.filter((t) => t.kind === "clip");
    expect(clipTurns.map((t) => t.text)).toEqual(["Goodbye."]);
    expect(turnStore.turns.filter((t) => t.role === "user").map((t) => t.text)).toEqual(["Bye."]);
    expect(llm.recordedCalls).toHaveLength(0);
    rt.close();
  });
});
