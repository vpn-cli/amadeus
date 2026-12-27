import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import type { VadSegmentEvent, VadSegmenter } from "../adapters/types.js";
import { openDatabase } from "../db/client.js";
import { TurnRepository } from "../db/repo.js";
import { buildSessionConfigSnapshot, DbTurnStore } from "../db/turn-store.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { VirtualClock } from "../runtime/clock.js";
import {
  SessionRuntime,
  type SessionTransport,
} from "../runtime/session-runtime.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { CallRecorder, type CallRecordManifest } from "./call-recorder.js";

/**
 * The mic range of a turn with no transcript (docs/call-record.md, `mic`).
 * Live call of 2026-12-27: a short sound while the agent spoke got
 * `mic.end_ms` = `mic.duration_ms`, because only a VAD end in LISTENING
 * gave the end to the record. The runtime has the real CallRecorder and the
 * real DbTurnStore with SQLite in memory.
 */

const SESSION_ID = "44444444-4444-4444-8444-444444444444";
const FRAME_MS = 20;

/** Utterance 1 (turn 1, "hello"): frames 0..8. */
const U1_START_SEQ = 0;
const U1_T0_SEQ = 8;
/** Utterance 2 (turn 2, no transcript): frames 30..45, while the agent speaks. */
const U2_START_SEQ = 30;
const U2_CONFIRM_SEQ = 40;
const U2_T0_SEQ = 45;
const U2_END_SEQ = 60;
/** The last mic frame of the call. */
const LAST_SEQ = 120;

function createTestLogger(): FastifyBaseLogger {
  const noop = (): void => {};
  const make = (): FastifyBaseLogger =>
    ({
      level: "debug",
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

/** A VAD that gives the events of two utterances at fixed mic seq values. */
function twoUtteranceVad(): VadSegmenter {
  const bySeq = new Map<number, readonly VadSegmentEvent[]>([
    [2, [{ type: "speech_confirm", seq: 2, startSeq: U1_START_SEQ }]],
    [10, [{ type: "speech_end", seq: 10, t0Seq: U1_T0_SEQ, vadEndMs: 576 }]],
    [
      U2_CONFIRM_SEQ,
      [{ type: "speech_confirm", seq: U2_CONFIRM_SEQ, startSeq: U2_START_SEQ }],
    ],
    [
      U2_END_SEQ,
      [{ type: "speech_end", seq: U2_END_SEQ, t0Seq: U2_T0_SEQ, vadEndMs: 576 }],
    ],
  ]);
  return {
    feedFrame: (_frame: Uint8Array, seq: number): readonly VadSegmentEvent[] =>
      bySeq.get(seq) ?? [],
    reset: () => {},
    close: async () => {},
  };
}

/**
 * Turn 1 says "hello" and the agent replies with 3 s of audio. Turn 2 is a
 * short sound with no transcript (the fake STT gives "" by default).
 */
function startCall() {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const logger = createTestLogger();
  const config = {
    ...DEFAULT_SESSION_CONFIG,
    llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
  };
  const sentJson: ServerJsonEvent[] = [];
  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: () => {},
    close: () => {},
    ping: () => {},
    getBufferedAmount: () => 0,
  };
  const manifests: CallRecordManifest[] = [];
  const writer = {
    append: async (): Promise<void> => {},
    finalize: async (m: CallRecordManifest): Promise<void> => {
      manifests.push(m);
    },
  };
  const recorder = new CallRecorder({ sessionId: SESSION_ID, writer, log: logger });
  const handle = openDatabase(":memory:");
  const repo = new TurnRepository(handle.db);
  const turnStore = new DbTurnStore({
    sessionId: SESSION_ID,
    repository: repo,
    sessionConfig: buildSessionConfigSnapshot({ mode: "agent", config }),
    logger,
    clock,
  });
  const vad = twoUtteranceVad();
  const rt = new SessionRuntime({
    sessionId: SESSION_ID,
    config,
    clock,
    scheduler,
    logger,
    vadAdapter: { name: "inline-vad", open: async () => vad },
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: [{ text: "hello", latencyMs: 5 }],
    }),
    llmAdapters: [
      new FakeLlmAdapter({
        scheduler,
        responses: [{ kind: "reply", text: "Hi there, how can I help?", latencyMs: 5 }],
      }),
    ],
    ttsAdapter: new FakeTtsAdapter({
      scheduler,
      turns: [{ durationMs: 3000, firstAudioLatencyMs: 20 }],
    }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport,
    callRecord: recorder,
  });

  /** Starts the call and waits for session_ready. */
  async function begin(): Promise<void> {
    rt.startSession("UTC", 1);
    await flushMicrotasks();
    expect(sentJson[0]).toMatchObject({ type: "session_ready" });
  }

  let nextSeq = 0;
  /** Gives mic frames through `lastSeq`, with 20 ms of virtual time for each frame. */
  async function feedThrough(lastSeq: number): Promise<void> {
    for (; nextSeq <= lastSeq; nextSeq += 1) {
      scheduler.advanceBy(FRAME_MS);
      await flushMicrotasks();
      rt.handleMicFrame(new Uint8Array(640));
      await flushMicrotasks();
    }
  }

  /** Ends the call and gives the record and the turn ids of the turn_metrics rows. */
  async function finish(): Promise<{
    readonly manifest: CallRecordManifest | undefined;
    readonly metricTurnIds: readonly number[];
  }> {
    rt.handleEndCall();
    await flushMicrotasks();
    for (let i = 0; i < 100; i += 1) {
      scheduler.advanceBy(50);
      await flushMicrotasks();
    }
    rt.close();
    await recorder.closed;
    const metricTurnIds =
      repo.getSession(SESSION_ID)?.metrics.map((m) => m.turn_id) ?? [];
    handle.close();
    return { manifest: manifests[0], metricTurnIds };
  }

  return { rt, begin, feedThrough, finish };
}

function micOf(
  manifest: CallRecordManifest | undefined,
  turnId: number,
): { readonly start_ms: number; readonly end_ms: number } | null | undefined {
  return manifest?.turns.find((t) => t.turn_id === turnId)?.mic;
}

describe("mic end rule: a turn with no transcript ends at its own VAD end", () => {
  it("a sound while the agent speaks, then a false interrupt", async () => {
    const call = startCall();
    await call.begin();
    await call.feedThrough(U2_START_SEQ);
    expect(call.rt.state.state).toBe("SPEAKING");

    await call.feedThrough(U2_END_SEQ);
    expect(call.rt.state.state).toBe("SPEAKING");
    await call.feedThrough(U2_END_SEQ + 10);
    // The fake STT gave "" for turn 2, so the capture is gone.
    expect(call.rt.state.captureTurnId).toBeNull();
    // The client resumes the paused reply: a false interrupt.
    call.rt.handleResume(1, 1200, 300);
    await call.feedThrough(100);
    call.rt.handlePlaybackDone(1, 3000);
    await call.feedThrough(LAST_SEQ);

    const { manifest, metricTurnIds } = await call.finish();
    expect(manifest).toBeDefined();
    expect(manifest!.mic.duration_ms).toBe((LAST_SEQ + 1) * FRAME_MS);
    expect(micOf(manifest, 1)).toEqual({
      start_ms: U1_START_SEQ * FRAME_MS,
      end_ms: (U1_T0_SEQ + 1) * FRAME_MS,
    });
    expect(micOf(manifest, 2)).toEqual({
      start_ms: U2_START_SEQ * FRAME_MS,
      end_ms: (U2_T0_SEQ + 1) * FRAME_MS,
    });
    // Turn 2 is not a real turn: it has no turn_metrics row.
    expect(metricTurnIds).toEqual([1]);
  });

  it("an echo: the sound continues after playback_done and ends before 250 ms", async () => {
    const call = startCall();
    await call.begin();
    await call.feedThrough(U2_END_SEQ - 3);
    expect(call.rt.state.state).toBe("SPEAKING");
    expect(call.rt.state.captureTurnId).toBe(2);

    call.rt.handlePlaybackDone(1, 3000);
    await call.feedThrough(U2_END_SEQ - 1);
    expect(call.rt.state.state).toBe("LISTENING");
    expect(call.rt.state.echoSuspect).toBe(true);

    await call.feedThrough(U2_END_SEQ);
    // VAD_END with echoSuspect: the reducer discards the capture.
    expect(call.rt.state.captureTurnId).toBeNull();
    await call.feedThrough(LAST_SEQ);

    const { manifest, metricTurnIds } = await call.finish();
    expect(manifest).toBeDefined();
    expect(manifest!.mic.duration_ms).toBe((LAST_SEQ + 1) * FRAME_MS);
    expect(micOf(manifest, 2)).toEqual({
      start_ms: U2_START_SEQ * FRAME_MS,
      end_ms: (U2_T0_SEQ + 1) * FRAME_MS,
    });
    expect(metricTurnIds).toEqual([1]);
  });
});
