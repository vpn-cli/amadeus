import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import {
  FakeLlmAdapter,
  type ScriptedLlmResponse,
} from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter, type ScriptedSttTurn } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter, type ScriptedTtsTurn } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { AdapterError, type LlmAdapter } from "../adapters/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { VirtualClock } from "../runtime/clock.js";
import {
  SessionRuntime,
  type SessionTransport,
} from "../runtime/session-runtime.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore } from "../runtime/turn-store.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import type { SessionConfig } from "../session/types.js";
import { ZERO_USAGE_COUNTERS, type TurnUsageRow } from "./types.js";

/** One mic frame: 640 B of PCM16LE mono 16 kHz = 20 ms. */
const MIC_FRAME_BYTES = 640;
const MIC_FRAME_MS = 20;
/** The last mic frame seq of the call: the FakeVadAdapter speech_end seq. */
const LAST_MIC_SEQ = 54;

function createSilentLogger(): FastifyBaseLogger {
  const noop = (): void => {};
  const logger = {
    level: "silent",
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    trace: noop,
    silent: noop,
    child: (): FastifyBaseLogger => logger,
  } as unknown as FastifyBaseLogger;
  return logger;
}

async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

/** A usage row with each counter that is not named equal to 0. */
function row(
  key: Pick<TurnUsageRow, "turnId" | "stage" | "adapter" | "model">,
  counters: Partial<Omit<TurnUsageRow, "turnId" | "stage" | "adapter" | "model">>,
): TurnUsageRow {
  return { ...key, ...ZERO_USAGE_COUNTERS, ...counters };
}

/**
 * Runs one call on SessionRuntime with fake adapters, virtual time and an
 * InMemoryTurnStore. No WebSocket, no real time and no API key.
 */
async function runOneCall(options: {
  readonly sttText: string;
  readonly createLlmAdapters: (
    scheduler: VirtualTimerScheduler,
  ) => readonly LlmAdapter[];
  readonly config?: SessionConfig;
}) {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const sentJson: ServerJsonEvent[] = [];
  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: () => {},
    close: () => {},
    ping: () => {},
    getBufferedAmount: () => 0,
  };
  const config = options.config ?? DEFAULT_SESSION_CONFIG;
  const vadAdapter = new FakeVadAdapter({
    labels: [{ index: 1, startMs: 100, endMs: 500, text: "t1" }],
  });
  const sttAdapter = new FakeSttAdapter({
    scheduler,
    turns: [{ text: options.sttText, latencyMs: 40 }],
  });
  const llmAdapters = options.createLlmAdapters(scheduler);
  const ttsAdapter = new FakeTtsAdapter({ scheduler });
  const turnStore = new InMemoryTurnStore();
  const runtime = new SessionRuntime({
    sessionId: "usage-test",
    config,
    clock,
    scheduler,
    logger: createSilentLogger(),
    vadAdapter,
    sttAdapter,
    llmAdapters,
    ttsAdapter,
    toolExecutor: new FakeToolExecutor({ scheduler }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport,
  });

  // 1. Start the session and let the pre-warm finish.
  runtime.startSession("UTC", 1);
  await flushMicrotasks();
  // 2. Send the mic frames seq 0 to 54.
  const frame = new Uint8Array(MIC_FRAME_BYTES);
  for (let seq = 0; seq <= LAST_MIC_SEQ; seq += 1) {
    clock.advance(MIC_FRAME_MS);
    runtime.handleMicFrame(frame);
  }
  // 3. Advance the scheduler by 600 ms in steps of 10 ms.
  for (let elapsed = 0; elapsed < 600; elapsed += 10) {
    scheduler.advanceBy(10);
    await flushMicrotasks();
  }
  // 4. The client played the reply.
  runtime.handlePlaybackDone(1, 160);
  // 5. End the call.
  runtime.handleEndCall();
  await flushMicrotasks();

  return { runtime, turnStore, sttAdapter, ttsAdapter, llmAdapters, sentJson };
}

describe("runtime usage measurement", () => {
  it("stores STT audio, LLM tokens and TTS characters for a tool turn with a spoken ack", async () => {
    const responses: readonly ScriptedLlmResponse[] = [
      {
        kind: "tool_call",
        preToolText: "Let me check that for you.",
        calls: [
          {
            id: "c1",
            name: "get_order_status",
            argumentsJson: '{"order_id":"1042"}',
          },
        ],
        latencyMs: 20,
      },
      { kind: "reply", text: "Your order 1042 has shipped.", latencyMs: 20 },
    ];
    const { turnStore, sttAdapter, ttsAdapter, sentJson } = await runOneCall({
      sttText: "Check order 1042",
      createLlmAdapters: (scheduler) => [
        new FakeLlmAdapter({ scheduler, responses }),
      ],
    });

    // Hand calculation of the STT audio:
    // FakeVadAdapter gives speech_confirm at seq ceil((100 + 256) / 20) = 18
    // and speech_end at seq ceil((500 + 576) / 20) = 54.
    // The burst sends the frames 0 to 18 (19 frames), then the frames 19 to 54
    // go one by one (36 frames): 55 frames * 20 ms = 1100 ms.
    const expectedFrames = 19 + 36;
    const expectedSttAudioMs = expectedFrames * MIC_FRAME_MS;
    expect(expectedSttAudioMs).toBe(1100);

    // Hand calculation of the LLM tokens: FakeLlmAdapter reports 25 prompt and
    // 12 completion tokens for a tool call, and 20 and 10 for a reply.
    const expectedPromptTokens = 25 + 20;
    const expectedCompletionTokens = 12 + 10;

    // Hand calculation of the TTS characters: the spoken ack and the reply in
    // spoken form ("1042" is spoken digit by digit).
    const ackText = "Let me check that for you.";
    const replyText = "Your order 1 0 4 2 has shipped.";
    expect(ackText.length).toBe(26);
    expect(replyText.length).toBe(31);
    const expectedTtsChars = 26 + 31;

    expect(turnStore.usage).toEqual([
      row(
        { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" },
        { sttAudioMs: 1100 },
      ),
      row(
        { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" },
        {
          llmPromptTokens: 45,
          llmCompletionTokens: 22,
          llmRequests: 2,
          llmRequestsWithoutUsage: 0,
        },
      ),
      row(
        { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" },
        { ttsChars: 57 },
      ),
    ]);

    const [sttRow, llmRow, ttsRow] = turnStore.usage;
    expect(llmRow?.llmPromptTokens).toBe(expectedPromptTokens);
    expect(llmRow?.llmCompletionTokens).toBe(expectedCompletionTokens);

    // Compare with what the fakes received.
    const sttSession = sttAdapter.sessions[0]!;
    expect(sttSession.pushedFrames).toBe(expectedFrames);
    expect(sttRow?.sttAudioMs).toBe(sttSession.pushedFrames * MIC_FRAME_MS);
    expect(sttRow?.sttAudioMs).toBe(expectedSttAudioMs);

    const ttsSession = ttsAdapter.sessions[0]!;
    expect(ttsSession.pushedTexts).toEqual([ackText, replyText]);
    const pushedChars = ttsSession.pushedTexts.reduce(
      (sum, text) => sum + text.length,
      0,
    );
    expect(ttsRow?.ttsChars).toBe(pushedChars);
    expect(ttsRow?.ttsChars).toBe(expectedTtsChars);

    // The turn had a spoken ack and ended normally.
    const audioStarts = sentJson
      .filter((ev) => ev.type === "audio_start")
      .map((ev) => (ev.type === "audio_start" ? ev.kind : null));
    expect(audioStarts).toEqual(["ack", "reply"]);
    expect(turnStore.metrics.map((m) => m.outcome)).toEqual(["ok"]);
  });

  it("counts an LLM request with no usage on the model that failed and the tokens on the model that replied", async () => {
    const config: SessionConfig = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: [
        { provider: "groq", model: "model-a", reasoningEffort: "low" },
        { provider: "groq", model: "model-b", reasoningEffort: "low" },
      ],
    };
    const { turnStore, sttAdapter, ttsAdapter, llmAdapters } = await runOneCall({
      sttText: "Hello agent",
      config,
      createLlmAdapters: (scheduler) => [
        new FakeLlmAdapter({
          scheduler,
          model: "model-a",
          responses: [
            {
              kind: "error",
              error: new AdapterError({
                stage: "llm",
                code: "llm_rate_limit",
                message: "429 limit",
                retryable: true,
              }),
              latencyMs: 5,
            },
          ],
        }),
        new FakeLlmAdapter({
          scheduler,
          model: "model-b",
          responses: [{ kind: "reply", text: "Recovered reply.", latencyMs: 5 }],
        }),
      ],
    });

    // One request on each model.
    expect(
      llmAdapters.map((a) => (a as FakeLlmAdapter).recordedCalls.length),
    ).toEqual([1, 1]);
    expect(turnStore.errors.map((e) => e.code)).toEqual(["llm_rate_limit"]);

    // Hand calculation: 55 frames * 20 ms = 1100 ms of STT audio; model-a
    // failed with no usage report; model-b replied with 20 prompt and 10
    // completion tokens; "Recovered reply." has 16 characters.
    expect("Recovered reply.".length).toBe(16);

    expect(turnStore.usage).toEqual([
      row(
        { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" },
        { sttAudioMs: 1100 },
      ),
      row(
        { turnId: 1, stage: "llm", adapter: "fake-llm", model: "model-a" },
        { llmRequests: 1, llmRequestsWithoutUsage: 1 },
      ),
      row(
        { turnId: 1, stage: "llm", adapter: "fake-llm", model: "model-b" },
        { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 },
      ),
      row(
        { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" },
        { ttsChars: 16 },
      ),
    ]);

    expect(sttAdapter.sessions[0]!.pushedFrames * MIC_FRAME_MS).toBe(1100);
    expect(ttsAdapter.sessions[0]!.pushedTexts).toEqual(["Recovered reply."]);
  });
});

/**
 * Runs the call of `runOneCall` with usage options for the fake STT turn and
 * the fake TTS turns. Each other step and each time is the same.
 */
async function runOneCallWithUsage(options: {
  readonly sttText: string;
  readonly createLlmAdapters: (
    scheduler: VirtualTimerScheduler,
  ) => readonly LlmAdapter[];
  readonly usageAudioMs?: ScriptedSttTurn["usageAudioMs"];
  readonly ttsTurns?: readonly ScriptedTtsTurn[];
}) {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const sentJson: ServerJsonEvent[] = [];
  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: () => {},
    close: () => {},
    ping: () => {},
    getBufferedAmount: () => 0,
  };
  const config = DEFAULT_SESSION_CONFIG;
  const vadAdapter = new FakeVadAdapter({
    labels: [{ index: 1, startMs: 100, endMs: 500, text: "t1" }],
  });
  const sttTurn: ScriptedSttTurn = {
    text: options.sttText,
    latencyMs: 40,
    ...(options.usageAudioMs !== undefined ? { usageAudioMs: options.usageAudioMs } : {}),
  };
  const sttAdapter = new FakeSttAdapter({ scheduler, turns: [sttTurn] });
  const llmAdapters = options.createLlmAdapters(scheduler);
  const ttsAdapter = new FakeTtsAdapter({
    scheduler,
    ...(options.ttsTurns !== undefined ? { turns: options.ttsTurns } : {}),
  });
  const turnStore = new InMemoryTurnStore();
  const runtime = new SessionRuntime({
    sessionId: "usage-test",
    config,
    clock,
    scheduler,
    logger: createSilentLogger(),
    vadAdapter,
    sttAdapter,
    llmAdapters,
    ttsAdapter,
    toolExecutor: new FakeToolExecutor({ scheduler }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport,
  });

  runtime.startSession("UTC", 1);
  await flushMicrotasks();
  const frame = new Uint8Array(MIC_FRAME_BYTES);
  for (let seq = 0; seq <= LAST_MIC_SEQ; seq += 1) {
    clock.advance(MIC_FRAME_MS);
    runtime.handleMicFrame(frame);
  }
  for (let elapsed = 0; elapsed < 600; elapsed += 10) {
    scheduler.advanceBy(10);
    await flushMicrotasks();
  }
  runtime.handlePlaybackDone(1, 160);
  runtime.handleEndCall();
  await flushMicrotasks();

  return { runtime, turnStore, sttAdapter, ttsAdapter, llmAdapters, sentJson };
}

/** One FakeLlmAdapter (model fake-qwen) with one reply "Recovered reply.". */
function replyLlm(scheduler: VirtualTimerScheduler): readonly LlmAdapter[] {
  return [
    new FakeLlmAdapter({
      scheduler,
      responses: [{ kind: "reply", text: "Recovered reply.", latencyMs: 5 }],
    }),
  ];
}

/** One FakeLlmAdapter with the tool call, the spoken ack and the reply of the first test. */
function toolLlm(scheduler: VirtualTimerScheduler): readonly LlmAdapter[] {
  return [
    new FakeLlmAdapter({
      scheduler,
      responses: [
        {
          kind: "tool_call",
          preToolText: "Let me check that for you.",
          calls: [
            {
              id: "c1",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 20,
        },
        { kind: "reply", text: "Your order 1042 has shipped.", latencyMs: 20 },
      ],
    }),
  ];
}

const STT_KEY = { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" } as const;
const LLM_KEY = { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" } as const;
const TTS_KEY = { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" } as const;

/** The rows of the reply call with no usage report (pipeline counts). */
const REPLY_PIPELINE_ROWS: readonly TurnUsageRow[] = [
  row(STT_KEY, { sttAudioMs: 1100 }),
  row(LLM_KEY, { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
  row(TTS_KEY, { ttsChars: 16 }),
];

describe("runtime usage from adapter reports", () => {
  it("(B) a turn with no report keeps the pipeline counts", async () => {
    const { turnStore, sttAdapter, ttsAdapter } = await runOneCallWithUsage({
      sttText: "Hello agent",
      createLlmAdapters: replyLlm,
    });

    expect(turnStore.usage).toStrictEqual(REPLY_PIPELINE_ROWS);
    for (const usageRow of turnStore.usage) {
      expect(Object.keys(usageRow)).toHaveLength(10);
      expect(usageRow).not.toHaveProperty("sttSource");
      expect(usageRow).not.toHaveProperty("ttsSource");
    }

    // The pipeline counts: mic frames * 20 ms, and the characters of the spoken text.
    const [sttRow, , ttsRow] = turnStore.usage;
    expect(sttAdapter.sessions[0]!.pushedFrames).toBe(55);
    expect(sttRow?.sttAudioMs).toBe(sttAdapter.sessions[0]!.pushedFrames * MIC_FRAME_MS);
    expect(ttsAdapter.sessions[0]!.pushedTexts).toEqual(["Recovered reply."]);
    expect(ttsRow?.ttsChars).toBe("Recovered reply.".length);
  });

  it("(A) 3 reports in one turn: the last STT report and the last TTS report are stored", async () => {
    const noReport = await runOneCallWithUsage({
      sttText: "Hello agent",
      createLlmAdapters: replyLlm,
    });
    const reported = await runOneCallWithUsage({
      sttText: "Hello agent",
      createLlmAdapters: replyLlm,
      usageAudioMs: [300, 700, 10_000],
      ttsTurns: [{ usageChars: [5, 12, 40] }],
    });

    expect(reported.turnStore.usage).toStrictEqual([
      row(STT_KEY, { sttAudioMs: 10_000, sttSource: "adapter" }),
      row(LLM_KEY, { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      row(TTS_KEY, { ttsChars: 40, ttsSource: "adapter" }),
    ]);
    const [sttRow, , ttsRow] = reported.turnStore.usage;
    expect(sttRow?.sttAudioMs).toBe(10_000);
    expect(ttsRow?.ttsChars).toBe(40);

    // The fakes got the same mic frames and the same text as with no report.
    expect(reported.sttAdapter.sessions[0]!.pushedFrames).toBe(55);
    expect(reported.ttsAdapter.sessions[0]!.pushedTexts).toEqual(["Recovered reply."]);

    // The reports do not change the events that the server sends.
    expect(reported.sentJson.length).toBeGreaterThan(0);
    expect(reported.sentJson).toStrictEqual(noReport.sentJson);
    expect(reported.turnStore.metrics.map((m) => m.outcome)).toEqual(["ok"]);
  });

  it("(E) reports that are not valid quantities are ignored", async () => {
    const { turnStore } = await runOneCallWithUsage({
      sttText: "Hello agent",
      createLlmAdapters: replyLlm,
      usageAudioMs: [Number.NaN],
      ttsTurns: [{ usageChars: [-1] }],
    });

    expect(turnStore.usage).toStrictEqual(REPLY_PIPELINE_ROWS);
  });

  it("(F) reports of 0 are stored with the source adapter", async () => {
    const { turnStore } = await runOneCallWithUsage({
      sttText: "Hello agent",
      createLlmAdapters: replyLlm,
      usageAudioMs: [0],
      ttsTurns: [{ usageChars: [0] }],
    });

    expect(turnStore.usage).toStrictEqual([
      row(STT_KEY, { sttAudioMs: 0, sttSource: "adapter" }),
      row(LLM_KEY, { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      row(TTS_KEY, { ttsChars: 0, ttsSource: "adapter" }),
    ]);
  });

  it("(C) a tool turn with a spoken ack: the row has the sum of the 2 TtsTurns", async () => {
    const noReport = await runOneCallWithUsage({
      sttText: "Check order 1042",
      createLlmAdapters: toolLlm,
    });
    const reported = await runOneCallWithUsage({
      sttText: "Check order 1042",
      createLlmAdapters: toolLlm,
      ttsTurns: [{ usageChars: [30] }, { usageChars: [8, 50] }],
    });

    // The ack TtsTurn reports 30 and the reply TtsTurn reports 8, then 50: 30 + 50 = 80.
    expect(reported.turnStore.usage).toStrictEqual([
      row(STT_KEY, { sttAudioMs: 1100 }),
      row(LLM_KEY, { llmPromptTokens: 45, llmCompletionTokens: 22, llmRequests: 2 }),
      row(TTS_KEY, { ttsChars: 80, ttsSource: "adapter" }),
    ]);
    expect(reported.turnStore.usage[0]).not.toHaveProperty("sttSource");
    expect(reported.ttsAdapter.sessions[0]!.pushedTexts).toEqual([
      "Let me check that for you.",
      "Your order 1 0 4 2 has shipped.",
    ]);

    // The reports do not change the events that the server sends.
    expect(reported.sentJson.length).toBeGreaterThan(0);
    expect(reported.sentJson).toStrictEqual(noReport.sentJson);
  });

  it("(D) a report on the ack TtsTurn only: the reply TtsTurn keeps its pipeline count", async () => {
    const { turnStore } = await runOneCallWithUsage({
      sttText: "Check order 1042",
      createLlmAdapters: toolLlm,
      ttsTurns: [{ usageChars: [30] }, {}],
    });

    // 30 (ack report) + 31 (characters of "Your order 1 0 4 2 has shipped.") = 61.
    expect("Your order 1 0 4 2 has shipped.".length).toBe(31);
    expect(turnStore.usage).toStrictEqual([
      row(STT_KEY, { sttAudioMs: 1100 }),
      row(LLM_KEY, { llmPromptTokens: 45, llmCompletionTokens: 22, llmRequests: 2 }),
      row(TTS_KEY, { ttsChars: 61, ttsSource: "adapter" }),
    ]);
  });
});
