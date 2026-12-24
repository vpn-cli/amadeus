import {
  decodeAgentAudioFrame,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import {
  FakeLlmAdapter,
  type ScriptedLlmResponse,
} from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import type {
  VadSegmentEvent,
  VadSegmenter,
} from "../adapters/types.js";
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

/**
 * The VAD of the call: the caller says "Can you check my order again", makes a
 * pause, then says "and tell me the status of 1042?". The second speech starts
 * before the reply of the first part plays, so the reducer aborts turn 1 and
 * starts it again with the same turn id (Row 8, abort and merge).
 */
function pauseInSentenceVad(): VadSegmenter {
  return {
    feedFrame: (_frame: Uint8Array, seq: number): readonly VadSegmentEvent[] => {
      if (seq === 2) {
        return [{ type: "speech_confirm", seq, startSeq: 0 }];
      }
      if (seq === 10) {
        return [{ type: "speech_end", seq, t0Seq: 8, vadEndMs: 576 }];
      }
      if (seq === 14) {
        return [{ type: "speech_confirm", seq, startSeq: 12 }];
      }
      if (seq === 30) {
        return [{ type: "speech_end", seq, t0Seq: 28, vadEndMs: 576 }];
      }
      return [];
    },
    reset: () => {},
    close: async () => {},
  };
}

/**
 * Runs the call of live call 1, finding A, with the real SessionRuntime, the
 * default PacedAudioSink (no createAudioSink option) and a virtual clock.
 */
async function runMergedTurnCall(withTool: boolean) {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const sentJson: ServerJsonEvent[] = [];
  const sentBinary: Uint8Array[] = [];
  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: (buf) => sentBinary.push(buf.slice()),
    close: () => {},
    ping: () => {},
    getBufferedAmount: () => 0,
  };
  const config = {
    ...DEFAULT_SESSION_CONFIG,
    llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
  };
  const responses: ScriptedLlmResponse[] = [
    { kind: "reply", text: "This reply is aborted.", latencyMs: 1000 },
    ...(withTool
      ? [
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
          } satisfies ScriptedLlmResponse,
        ]
      : []),
    { kind: "reply", text: "Your order is in transit.", latencyMs: 5 },
  ];
  const llm = new FakeLlmAdapter({ scheduler, responses });
  const turnStore = new InMemoryTurnStore();
  const vad = pauseInSentenceVad();
  const rt = new SessionRuntime({
    sessionId: "sess-turn-merge",
    config,
    clock,
    scheduler,
    logger: createTestLogger(),
    vadAdapter: { name: "inline-vad", open: async () => vad },
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: [
        { text: "Can you check my order again", latencyMs: 5 },
        { text: "and tell me the status of 1042?", latencyMs: 5 },
      ],
    }),
    llmAdapters: [llm],
    ttsAdapter: new FakeTtsAdapter({
      scheduler,
      turns: [{ durationMs: 300, firstAudioLatencyMs: 20 }],
    }),
    toolExecutor: new FakeToolExecutor({
      scheduler,
      behaviors: { get_order_status: { latencyMs: 5 } },
    }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport,
  });

  rt.startSession("UTC", 1);
  await flushMicrotasks();
  for (let i = 0; i <= 40; i += 1) {
    await advanceVirtual(scheduler, 20);
    rt.handleMicFrame(new Uint8Array(640));
    await flushMicrotasks();
  }
  await advanceVirtual(scheduler, 4000);

  const frames = sentBinary.map((b) => decodeAgentAudioFrame(b));
  return { rt, llm, turnStore, sentJson, frames };
}

describe("turn merge audio (live call 1, finding A)", () => {
  it("sends the ack clip and the reply of a tool turn that was aborted and merged", async () => {
    const { rt, llm, turnStore, sentJson, frames } = await runMergedTurnCall(true);

    expect(sentJson.filter((e) => e.type === "audio_start")).toEqual([
      { type: "audio_start", turn_id: 1, kind: "ack", seq: 0 },
      { type: "audio_start", turn_id: 1, kind: "reply", seq: 38 },
    ]);
    expect(frames).toHaveLength(53);
    expect(frames.every((f) => f.header.turn_id === 1)).toBe(true);
    expect(sentJson.filter((e) => e.type === "agent_audio_end")).toEqual([
      { type: "agent_audio_end", turn_id: 1, total_bytes: 50216 },
    ]);
    expect(turnStore.errors).toEqual([]);
    expect(sentJson.some((e) => e.type === "error")).toBe(false);
    expect(turnStore.turns.some((t) => t.kind === "clip")).toBe(false);
    expect(llm.recordedCalls.length).toBe(3);
    expect(rt.state.state).toBe("SPEAKING");

    rt.close();
  });

  it("sends the reply of a turn with no tool that was aborted and merged", async () => {
    const { rt, llm, turnStore, sentJson, frames } = await runMergedTurnCall(false);

    expect(sentJson.filter((e) => e.type === "audio_start")).toEqual([
      { type: "audio_start", turn_id: 1, kind: "reply", seq: 0 },
    ]);
    expect(frames).toHaveLength(15);
    expect(frames.every((f) => f.header.turn_id === 1)).toBe(true);
    expect(sentJson.filter((e) => e.type === "agent_audio_end")).toEqual([
      { type: "agent_audio_end", turn_id: 1, total_bytes: 14400 },
    ]);
    expect(turnStore.errors).toEqual([]);
    expect(llm.recordedCalls.length).toBe(2);

    rt.close();
  });
});
