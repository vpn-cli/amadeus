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
import {
  FakeSttAdapter,
  type ScriptedSttTurn,
} from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import {
  FakeTtsAdapter,
  type ScriptedTtsTurn,
} from "../adapters/fakes/fake-tts.js";
import type { VadSegmentEvent, VadSegmenter } from "../adapters/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { VirtualClock } from "./clock.js";
import { FALLBACK_CLIP_TEXT } from "./executors/store.js";
import {
  AGENT_ERROR_CLIP_TEXT,
  selectFallbackClipVariant,
} from "./fallback-clip.js";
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

interface FailureCallOptions {
  readonly stt?: ScriptedSttTurn;
  readonly llm?: ScriptedLlmResponse;
  readonly tts?: ScriptedTtsTurn;
  readonly agentErrorClip?: Uint8Array;
}

/**
 * Runs one turn with the real SessionRuntime, the default PacedAudioSink (no
 * createAudioSink option), the fake adapters and a virtual clock. The options
 * make one stage of the turn fail.
 */
async function runFailureCall(options: FailureCallOptions) {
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
  const turnStore = new InMemoryTurnStore();
  const vad = oneUtteranceVad();
  const rt = new SessionRuntime({
    sessionId: "sess-fallback-clip",
    config,
    clock,
    scheduler,
    logger: createTestLogger(),
    vadAdapter: { name: "inline-vad", open: async () => vad },
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: [
        options.stt ?? { text: "What is the status of order 1042?", latencyMs: 5 },
      ],
    }),
    llmAdapters: [
      new FakeLlmAdapter({
        scheduler,
        responses: [
          options.llm ?? { kind: "reply", text: "Your order is in transit.", latencyMs: 5 },
        ],
      }),
    ],
    ttsAdapter: new FakeTtsAdapter({
      scheduler,
      turns: [options.tts ?? { durationMs: 300, firstAudioLatencyMs: 20 }],
    }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport,
    ...(options.agentErrorClip !== undefined
      ? { agentErrorClip: options.agentErrorClip }
      : {}),
  });

  rt.startSession("UTC", 1);
  await flushMicrotasks();
  for (let i = 0; i <= 12; i += 1) {
    await advanceVirtual(scheduler, 20);
    rt.handleMicFrame(new Uint8Array(640));
    await flushMicrotasks();
  }
  await advanceVirtual(scheduler, 6000);

  const frames = sentBinary.map((b) => decodeAgentAudioFrame(b));
  const clipTurn = turnStore.turns.find((t) => t.turnId === 2 && t.kind === "clip");
  rt.close();
  return { sentJson, frames, turnStore, clipTurn };
}

const AGENT_ERROR_AUDIO_BYTES = 9600;

describe("fallback clip by its cause (live call 1, finding B)", () => {
  it("selectFallbackClipVariant gives agent_error only for the cause agent_error with audio", () => {
    const audio = new Uint8Array(AGENT_ERROR_AUDIO_BYTES);
    expect(selectFallbackClipVariant(undefined, undefined)).toBe("not_heard");
    expect(selectFallbackClipVariant("not_heard", audio)).toBe("not_heard");
    expect(selectFallbackClipVariant(undefined, audio)).toBe("not_heard");
    expect(selectFallbackClipVariant("agent_error", undefined)).toBe("not_heard");
    expect(selectFallbackClipVariant("agent_error", new Uint8Array(0))).toBe("not_heard");
    expect(selectFallbackClipVariant("agent_error", audio)).toBe("agent_error");
  });

  it("AGENT_ERROR_CLIP_TEXT does not say that the caller was not heard", () => {
    expect(AGENT_ERROR_CLIP_TEXT).not.toMatch(/catch|hear/i);
    expect(AGENT_ERROR_CLIP_TEXT).not.toBe(FALLBACK_CLIP_TEXT);
  });

  it("an empty LLM reply plays the agent error clip", async () => {
    const { sentJson, frames, clipTurn } = await runFailureCall({
      llm: { kind: "reply", text: "", latencyMs: 5 },
      agentErrorClip: new Uint8Array(AGENT_ERROR_AUDIO_BYTES),
    });

    expect(sentJson.filter((e) => e.type === "audio_start")).toEqual([
      { type: "audio_start", turn_id: 2, kind: "clip", seq: 0 },
    ]);
    expect(sentJson.filter((e) => e.type === "agent_audio_end")).toEqual([
      { type: "agent_audio_end", turn_id: 2, total_bytes: AGENT_ERROR_AUDIO_BYTES },
    ]);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((f) => f.header.turn_id === 2)).toBe(true);
    expect(clipTurn?.text).toBe(AGENT_ERROR_CLIP_TEXT);
  });

  it("a TTS first audio timeout plays the agent error clip", async () => {
    const { sentJson, frames, turnStore, clipTurn } = await runFailureCall({
      tts: { durationMs: 300, firstAudioLatencyMs: 5000 },
      agentErrorClip: new Uint8Array(AGENT_ERROR_AUDIO_BYTES),
    });

    expect(sentJson.filter((e) => e.type === "audio_start")).toEqual([
      { type: "audio_start", turn_id: 2, kind: "clip", seq: 0 },
    ]);
    expect(sentJson.filter((e) => e.type === "agent_audio_end")).toEqual([
      { type: "agent_audio_end", turn_id: 2, total_bytes: AGENT_ERROR_AUDIO_BYTES },
    ]);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((f) => f.header.turn_id === 2)).toBe(true);
    expect(clipTurn?.text).toBe(AGENT_ERROR_CLIP_TEXT);
    expect(turnStore.errors).toContainEqual(
      expect.objectContaining({ turnId: 1, stage: "tts", code: "tts_timeout" }),
    );
  });

  it("an STT timeout plays the present fallback clip", async () => {
    const { sentJson, turnStore, clipTurn } = await runFailureCall({
      stt: { text: "", latencyMs: 5000 },
      agentErrorClip: new Uint8Array(AGENT_ERROR_AUDIO_BYTES),
    });

    expect(sentJson.filter((e) => e.type === "agent_audio_end")).toEqual([
      { type: "agent_audio_end", turn_id: 2, total_bytes: 124198 },
    ]);
    expect(clipTurn?.text).toBe(FALLBACK_CLIP_TEXT);
    expect(turnStore.errors).toContainEqual(
      expect.objectContaining({ stage: "stt", code: "stt_timeout" }),
    );
  });

  it("with no agent error audio, an empty LLM reply plays the present fallback clip", async () => {
    const { sentJson, clipTurn } = await runFailureCall({
      llm: { kind: "reply", text: "", latencyMs: 5 },
    });

    expect(sentJson.filter((e) => e.type === "agent_audio_end")).toEqual([
      { type: "agent_audio_end", turn_id: 2, total_bytes: 124198 },
    ]);
    expect(clipTurn?.text).toBe(FALLBACK_CLIP_TEXT);
  });
});
