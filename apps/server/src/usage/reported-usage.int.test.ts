import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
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
import { parsePriceTable } from "./price-table.js";
import { buildCallCostReport, renderCallCostText } from "./report.js";
import { ZERO_USAGE_COUNTERS, type TurnUsageRow } from "./types.js";

/*
 * The 2-turn call of call-cost.int.test.ts (same VAD labels, STT texts, LLM
 * script, mic frames and time steps), with usage reports of the fake adapters.
 *
 * Turn 1: the fake STT reports 10000 ms of audio, and the fake TTS reports
 * 10, then 20, then 33 characters for the reply TtsTurn. The stored values are
 * the last reports: 10000 ms and 33 characters, with the source adapter.
 * Turn 2: no report. The stored values are the pipeline counts:
 * 65 frames * 20 ms = 1300 ms, and "Your order 1 0 4 2 has shipped." = 31.
 *
 * Cost with the test table:
 * - STT adapter: 10000 / 60000 * 0.006 = 0.001 USD.
 * - STT pipeline: 1300 / 60000 * 0.006 = 0.00013 USD.
 * - LLM: 65 / 1e6 * 1 + 32 / 1e6 * 2 = 0.000129 USD.
 * - TTS adapter: 33 / 1000 * 0.03 = 0.00099 USD.
 * - TTS pipeline: 31 / 1000 * 0.03 = 0.00093 USD.
 * - Total: 0.001 + 0.00013 + 0.000129 + 0.00099 + 0.00093 = 0.003179 USD.
 * - For each minute: 0.003179 / (5750 / 60000) = 0.03317217391304347 USD.
 */

const SESSION_ID = "55555555-5555-4555-8555-555555555555";
const MIC_FRAME_BYTES = 640;
const MIC_FRAME_MS = 20;
const TEST_SOURCE_URL = "https://example.test/prices";
const TEST_CHECKED_ON = "2026-12-24";

const TEST_PRICE_TABLE = parsePriceTable({
  version: 1,
  currency: "USD",
  entries: [
    {
      stage: "stt",
      provider: "test",
      model: "test-stt",
      adapter: "fake-stt",
      unit: "usd_per_audio_minute",
      price: 0.006,
      sourceUrl: TEST_SOURCE_URL,
      checkedOn: TEST_CHECKED_ON,
    },
    {
      stage: "llm",
      provider: "test",
      model: "fake-qwen",
      adapter: "fake-llm",
      unit: "usd_per_million_tokens",
      inputPrice: 1,
      outputPrice: 2,
      sourceUrl: TEST_SOURCE_URL,
      checkedOn: TEST_CHECKED_ON,
    },
    {
      stage: "tts",
      provider: "test",
      model: "test-tts",
      adapter: "fake-tts",
      unit: "usd_per_thousand_characters",
      price: 0.03,
      sourceUrl: TEST_SOURCE_URL,
      checkedOn: TEST_CHECKED_ON,
    },
  ],
});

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

let handle: DatabaseHandle | null = null;

afterEach(() => {
  handle?.close();
  handle = null;
});

/**
 * Runs the 2-turn call on SessionRuntime with fake adapters, virtual time and
 * a DbTurnStore on an in-memory SQLite database. The fake STT and the fake
 * TTS report usage for turn 1 only. No WebSocket, no real time
 * and no API key.
 */
async function runTwoTurnCall() {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  handle = openDatabase(":memory:");
  const repo = new TurnRepository(handle.db);
  const logger = createSilentLogger();
  const turnStore = new DbTurnStore({
    sessionId: SESSION_ID,
    repository: repo,
    sessionConfig: buildSessionConfigSnapshot({
      mode: "agent",
      config: DEFAULT_SESSION_CONFIG,
    }),
    logger,
    clock,
  });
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
    labels: [
      { index: 1, startMs: 100, endMs: 500, text: "t1" },
      { index: 2, startMs: 4000, endMs: 4600, text: "t2" },
    ],
  });
  const sttAdapter = new FakeSttAdapter({
    scheduler,
    turns: [
      { text: "Hello agent", latencyMs: 40, usageAudioMs: [10_000] },
      { text: "Check order 1042", latencyMs: 40 },
    ],
  });
  const llmAdapter = new FakeLlmAdapter({
    scheduler,
    responses: [
      { kind: "reply", text: "Hello! How can I help you today?", latencyMs: 20 },
      {
        kind: "tool_call",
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
  });
  const ttsAdapter = new FakeTtsAdapter({
    scheduler,
    turns: [{ usageChars: [10, 20, 33] }, {}],
  });
  const runtime = new SessionRuntime({
    sessionId: SESSION_ID,
    config,
    clock,
    scheduler,
    logger,
    vadAdapter,
    sttAdapter,
    llmAdapters: [llmAdapter],
    ttsAdapter,
    toolExecutor: new FakeToolExecutor({ scheduler }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport,
  });

  const frame = new Uint8Array(MIC_FRAME_BYTES);
  const feed = (fromSeq: number, toSeq: number): void => {
    for (let seq = fromSeq; seq <= toSeq; seq += 1) {
      clock.advance(MIC_FRAME_MS);
      runtime.handleMicFrame(frame);
    }
  };
  const advance = async (totalMs: number): Promise<void> => {
    for (let elapsed = 0; elapsed < totalMs; elapsed += 10) {
      scheduler.advanceBy(10);
      await flushMicrotasks();
    }
  };

  // 1. Start the session and let the pre-warm finish.
  runtime.startSession("Asia/Kolkata", 1);
  await flushMicrotasks();
  // 2. Turn 1: the mic frames seq 0 to 54.
  feed(0, 54);
  // 3. Let turn 1 finish.
  await advance(150);
  // 4. The client played the reply of turn 1.
  runtime.handlePlaybackDone(1, 160);
  // 5. Turn 2: the mic frames seq 55 to 259.
  feed(55, 259);
  // 6. Let turn 2 finish.
  await advance(400);
  // 7. The client played the reply of turn 2.
  runtime.handlePlaybackDone(2, 160);
  // 8. End the call.
  runtime.handleEndCall();
  await flushMicrotasks();

  return { repo, sttAdapter, ttsAdapter, sentJson };
}
describe("cost of one call with usage reports of the adapters", () => {
  it("stores the last report of turn 1 and the pipeline counts of turn 2", async () => {
    const { repo, sttAdapter, ttsAdapter } = await runTwoTurnCall();

    // The fakes got the same mic frames and the same text as with no report.
    expect(sttAdapter.sessions[0]?.pushedFrames).toBe(120);
    expect(ttsAdapter.sessions[0]?.pushedTexts).toEqual([
      "Hello!",
      "How can I help you today?",
      "Your order 1 0 4 2 has shipped.",
    ]);

    expect(repo.getTurnUsage(SESSION_ID)).toStrictEqual([
      row(
        { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" },
        { sttAudioMs: 10_000, sttSource: "adapter" },
      ),
      row(
        { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" },
        { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 },
      ),
      row(
        { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" },
        { ttsChars: 33, ttsSource: "adapter" },
      ),
      row(
        { turnId: 2, stage: "stt", adapter: "fake-stt", model: "" },
        { sttAudioMs: 65 * 20 },
      ),
      row(
        { turnId: 2, stage: "llm", adapter: "fake-llm", model: "fake-qwen" },
        { llmPromptTokens: 25 + 20, llmCompletionTokens: 12 + 10, llmRequests: 2 },
      ),
      row(
        { turnId: 2, stage: "tts", adapter: "fake-tts", model: "" },
        { ttsChars: 31 },
      ),
    ]);
    const rows = repo.getTurnUsage(SESSION_ID);
    expect(rows[3]?.sttAudioMs).toBe(1300);
    expect(rows[3]).not.toHaveProperty("sttSource");
    expect(rows[5]).not.toHaveProperty("ttsSource");
  });

  it("gives the cost lines of each source and the report text", async () => {
    const { repo } = await runTwoTurnCall();

    const report = buildCallCostReport(repo, SESSION_ID, TEST_PRICE_TABLE);
    expect(report).not.toBeNull();
    if (report === null) return;
    expect(report.cost.callDurationMs).toBe(5750);
    expect(report.cost.lines.map((line) => [line.stage, line.source])).toEqual([
      ["stt", "adapter"],
      ["stt", "pipeline"],
      ["llm", null],
      ["tts", "adapter"],
      ["tts", "pipeline"],
    ]);
    const [sttAdapterLine, sttPipelineLine, llmLine, ttsAdapterLine, ttsPipelineLine] =
      report.cost.lines;
    expect(sttAdapterLine?.costUsd).toBeCloseTo((10_000 / 60_000) * 0.006, 9);
    expect(sttPipelineLine?.costUsd).toBeCloseTo((1300 / 60_000) * 0.006, 9);
    expect(llmLine?.costUsd).toBeCloseTo((65 / 1e6) * 1 + (32 / 1e6) * 2, 9);
    expect(ttsAdapterLine?.costUsd).toBeCloseTo((33 / 1000) * 0.03, 9);
    expect(ttsPipelineLine?.costUsd).toBeCloseTo((31 / 1000) * 0.03, 9);
    expect(report.cost.totalUsd).toBeCloseTo(0.003179, 9);
    expect(report.cost.usdPerMinute).toBeCloseTo(0.03317217391304347, 9);
    expect(report.usageTotals).toEqual({
      sttAudioMs: 11_300,
      llmPromptTokens: 65,
      llmCompletionTokens: 32,
      llmRequests: 3,
      llmRequestsWithoutUsage: 0,
      ttsChars: 64,
    });

    const lines = renderCallCostText(report).split("\n");
    expect(lines[0]).toBe(`Session: ${SESSION_ID}`);
    expect(lines.slice(1)).toEqual([
      "Call duration: 5.750 s",
      "STT fake-stt: 10.000 s of audio (source: adapter), cost 0.001000 USD",
      "STT fake-stt: 1.300 s of audio (source: pipeline), cost 0.000130 USD",
      "LLM fake-llm fake-qwen: 65 prompt tokens, 32 completion tokens, 3 requests, 0 requests with no usage, cost 0.000129 USD",
      "TTS fake-tts: 33 characters (source: adapter), cost 0.000990 USD",
      "TTS fake-tts: 31 characters (source: pipeline), cost 0.000930 USD",
      "Total usage: 11.300 s of STT audio, 65 LLM prompt tokens, 32 LLM completion tokens, 64 TTS characters",
      "Total cost: 0.003179 USD",
      "Cost for each minute: 0.033172 USD",
    ]);
  });
});
