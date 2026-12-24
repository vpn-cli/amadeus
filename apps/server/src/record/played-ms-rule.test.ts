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

const SESSION_ID = "33333333-3333-4333-8333-333333333333";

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

async function advanceVirtual(
  scheduler: VirtualTimerScheduler,
  totalMs: number,
  stepMs = 10,
): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(stepMs, remaining);
    scheduler.advanceBy(step);
    await flushMicrotasks();
    remaining -= step;
  }
  await flushMicrotasks();
}

function oneUtteranceVad(): VadSegmenter {
  return {
    feedFrame: (_frame: Uint8Array, seq: number): readonly VadSegmentEvent[] => {
      if (seq === 2) {
        return [{ type: "speech_confirm", seq, startSeq: 0 }];
      }
      if (seq === 10) {
        return [{ type: "speech_end", seq, t0Seq: 8, vadEndMs: 576 }];
      }
      return [];
    },
    reset: () => {},
    close: async () => {},
  };
}

/**
 * A call with a tool turn: the ack clip plays, then the reply. The runtime has
 * the real CallRecorder (the record JSON) and the real DbTurnStore with SQLite
 * in memory. The route GET /sessions/:id returns turnRepository.getSession(id)
 * (apps/server/src/app.ts), so the test reads the same function.
 */
async function startToolCall(replyLatencyMs: number) {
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
  const vad = oneUtteranceVad();
  const rt = new SessionRuntime({
    sessionId: SESSION_ID,
    config,
    clock,
    scheduler,
    logger,
    vadAdapter: { name: "inline-vad", open: async () => vad },
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: [{ text: "What is the status of order 1042?", latencyMs: 5 }],
    }),
    llmAdapters: [
      new FakeLlmAdapter({
        scheduler,
        responses: [
          {
            kind: "tool_call",
            calls: [
              {
                id: "c1",
                name: "get_order_status",
                argumentsJson: '{"order_id":"1042"}',
              },
            ],
            latencyMs: 5,
          },
          {
            kind: "reply",
            text: "Good news! Order 1042 is on its way to you.",
            latencyMs: replyLatencyMs,
          },
        ],
      }),
    ],
    ttsAdapter: new FakeTtsAdapter({
      scheduler,
      turns: [{ durationMs: 3000, firstAudioLatencyMs: 20 }],
    }),
    toolExecutor: new FakeToolExecutor({
      scheduler,
      behaviors: { get_order_status: { latencyMs: 5 } },
    }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport,
    callRecord: recorder,
  });

  rt.startSession("UTC", 1);
  await flushMicrotasks();
  for (let i = 0; i <= 12; i += 1) {
    await advanceVirtual(scheduler, 20);
    rt.handleMicFrame(new Uint8Array(640));
    await flushMicrotasks();
  }

  /** Ends the call and gives played_ms of turn 1 in the record and in the database. */
  async function finish(): Promise<{
    readonly recordPlayedMs: number | null | undefined;
    readonly dbPlayedMs: number | null | undefined;
  }> {
    rt.handleEndCall();
    await flushMicrotasks();
    await advanceVirtual(scheduler, 5000);
    rt.close();
    await recorder.closed;
    const recordPlayedMs = manifests[0]?.turns.find((t) => t.turn_id === 1)?.played_ms;
    const dbPlayedMs = repo
      .getSession(SESSION_ID)
      ?.transcript.find((t) => t.turn_id === 1 && t.role === "agent")?.played_ms;
    handle.close();
    return { recordPlayedMs, dbPlayedMs };
  }

  return { rt, scheduler, sentJson, manifests, finish };
}

describe("played_ms rule: call record and GET /sessions/:id", () => {
  it("interrupt in SPEAKING after a clip ack: the record and the database hold the client value", async () => {
    const call = await startToolCall(5);
    await advanceVirtual(call.scheduler, 1500);
    expect(call.rt.state.state).toBe("SPEAKING");

    call.rt.handleInterrupt(1, 1500, 12);
    await flushMicrotasks();

    const { recordPlayedMs, dbPlayedMs } = await call.finish();
    expect(call.manifests).toHaveLength(1);
    expect(recordPlayedMs).toBe(1500);
    expect(dbPlayedMs).toBe(1500);
  });

  it("interrupt in THINKING while the ack clip plays: the record and the database hold the client value", async () => {
    const call = await startToolCall(2000);
    await advanceVirtual(call.scheduler, 100);
    expect(call.rt.state.state).toBe("THINKING");
    expect(call.rt.state.ackSentForTurn).toBe(true);

    call.rt.handleInterrupt(1, 300, 12);
    await flushMicrotasks();

    const { recordPlayedMs, dbPlayedMs } = await call.finish();
    expect(call.manifests).toHaveLength(1);
    expect(recordPlayedMs).toBe(300);
    expect(dbPlayedMs).toBe(300);
  });

  it("playback_done: the record and the database hold the client value", async () => {
    const call = await startToolCall(5);
    await advanceVirtual(call.scheduler, 5000);
    const end = call.sentJson.find(
      (e): e is Extract<ServerJsonEvent, { type: "agent_audio_end" }> =>
        e.type === "agent_audio_end" && e.turn_id === 1,
    );
    expect(end?.total_bytes).toBe(179816);
    const clientPlayedMs = end!.total_bytes / 48;
    expect(clientPlayedMs).toBe(3746.1666666666665);

    call.rt.handlePlaybackDone(1, clientPlayedMs);
    await flushMicrotasks();

    const { recordPlayedMs, dbPlayedMs } = await call.finish();
    expect(call.manifests).toHaveLength(1);
    expect(recordPlayedMs).toBe(clientPlayedMs);
    expect(dbPlayedMs).toBe(clientPlayedMs);
  });
});
