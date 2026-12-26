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
import { loadPriceTable, parsePriceTable } from "./price-table.js";
import { buildCallCostReport, renderCallCostText } from "./report.js";
import { ZERO_USAGE_COUNTERS, type TurnUsageRow } from "./types.js";

/*
 * Hand calculation of the 2-turn call of this test.
 *
 * STT audio (the audio that the runtime sends to STT):
 * - Turn 1: FakeVadAdapter gives speech_confirm at seq ceil((100 + 256) / 20) = 18
 *   and speech_end at seq ceil((500 + 576) / 20) = 54. The burst sends the
 *   frames 0 to 18 (19 frames), then the frames 19 to 54 go one by one
 *   (36 frames). 55 frames * 20 ms = 1100 ms.
 * - Turn 2: speech starts at seq 4000 / 20 = 200, speech_confirm at seq
 *   ceil(4256 / 20) = 213, speech_end at seq ceil(5176 / 20) = 259. The burst
 *   sends the frames 195 to 213 (19 frames, from start - 100 ms), then the
 *   frames 214 to 259 (46 frames). 65 frames * 20 ms = 1300 ms.
 * - All: 55 + 65 = 120 frames, 2400 ms.
 *
 * LLM tokens: FakeLlmAdapter reports 20 prompt and 10 completion tokens for a
 * reply, and 25 and 12 for a tool call.
 * - Turn 1: one reply: 20 and 10, 1 request.
 * - Turn 2: a tool call and a reply: 25 + 20 = 45 and 12 + 10 = 22, 2 requests.
 * - All: 65 prompt tokens, 32 completion tokens, 3 requests.
 *
 * TTS characters (the text that the pipeline sends to TTS):
 * - Turn 1: "Hello!" (6) + "How can I help you today?" (25) = 31.
 * - Turn 2: "Your order 1 0 4 2 has shipped." = 31 (the spoken form of 1042).
 *   The ack of turn 2 is the ack clip: 0 characters.
 * - All: 62 characters.
 *
 * Call duration: 55 * 20 + 150 + 205 * 20 + 400 = 5750 ms.
 *
 * Cost with the test table:
 * - STT: 2400 / 60000 * 0.006 = 0.00024 USD.
 * - LLM: 65 / 1e6 * 1 + 32 / 1e6 * 2 = 0.000065 + 0.000064 = 0.000129 USD.
 * - TTS: 62 / 1000 * 0.03 = 0.00186 USD.
 * - Total: 0.00024 + 0.000129 + 0.00186 = 0.002229 USD.
 * - For each minute: 0.002229 / (5750 / 60000) = 0.02325913043478261 USD.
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
 * a DbTurnStore on an in-memory SQLite database. No WebSocket, no real time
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
      { text: "Hello agent", latencyMs: 40 },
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
  const ttsAdapter = new FakeTtsAdapter({ scheduler });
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

describe("cost of one call", () => {
  it("runs one call on fake adapters and matches the hand-calculated usage and cost", async () => {
    const { repo, sttAdapter, ttsAdapter } = await runTwoTurnCall();

    // The fakes agree with the hand calculation.
    expect(sttAdapter.sessions[0]?.pushedFrames).toBe(55 + 65);
    expect(sttAdapter.sessions[0]?.pushedFrames).toBe(120);
    expect(ttsAdapter.sessions[0]?.pushedTexts).toEqual([
      "Hello!",
      "How can I help you today?",
      "Your order 1 0 4 2 has shipped.",
    ]);

    // The stored usage.
    expect(repo.getTurnUsage(SESSION_ID)).toEqual([
      row(
        { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" },
        { sttAudioMs: 55 * 20 },
      ),
      row(
        { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" },
        { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 },
      ),
      row(
        { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" },
        { ttsChars: 6 + 25 },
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

    // The cost with the test table.
    const report = buildCallCostReport(repo, SESSION_ID, TEST_PRICE_TABLE);
    expect(report).not.toBeNull();
    if (report === null) return;
    expect(report.sessionId).toBe(SESSION_ID);
    expect(report.endedAt).not.toBeNull();
    expect(report.cost.callDurationMs).toBe(55 * 20 + 150 + 205 * 20 + 400);
    expect(report.cost.callDurationMs).toBe(5750);
    expect(report.cost.lines.map((line) => line.stage)).toEqual(["stt", "llm", "tts"]);
    const [sttLine, llmLine, ttsLine] = report.cost.lines;
    expect(sttLine?.costUsd).toBeCloseTo((2400 / 60000) * 0.006, 9);
    expect(sttLine?.costUsd).toBeCloseTo(0.00024, 9);
    expect(llmLine?.costUsd).toBeCloseTo((65 / 1e6) * 1 + (32 / 1e6) * 2, 9);
    expect(llmLine?.costUsd).toBeCloseTo(0.000129, 9);
    expect(ttsLine?.costUsd).toBeCloseTo((62 / 1000) * 0.03, 9);
    expect(ttsLine?.costUsd).toBeCloseTo(0.00186, 9);
    expect(report.cost.totalUsd).toBeCloseTo(0.00024 + 0.000129 + 0.00186, 9);
    expect(report.cost.totalUsd).toBeCloseTo(0.002229, 9);
    expect(report.cost.usdPerMinute).toBeCloseTo(0.002229 / (5750 / 60000), 9);
    expect(report.cost.usdPerMinute).toBeCloseTo(0.02325913043478261, 9);

    // The sums over all usage rows of the call (hand calculation from the rows above).
    expect(report.usageTotals).toEqual({
      sttAudioMs: 55 * 20 + 65 * 20,
      llmPromptTokens: 20 + 25 + 20,
      llmCompletionTokens: 10 + 12 + 10,
      llmRequests: 1 + 2,
      llmRequestsWithoutUsage: 0,
      ttsChars: 6 + 25 + 31,
    });
    expect(report.usageTotals).toEqual({
      sttAudioMs: 2400,
      llmPromptTokens: 65,
      llmCompletionTokens: 32,
      llmRequests: 3,
      llmRequestsWithoutUsage: 0,
      ttsChars: 62,
    });

    expect(renderCallCostText(report)).toBe(
      [
        `Session: ${SESSION_ID}`,
        "Call duration: 5.750 s",
        "STT fake-stt: 2.400 s of audio (source: pipeline), cost 0.000240 USD",
        "LLM fake-llm fake-qwen: 65 prompt tokens, 32 completion tokens, 3 requests, 0 requests with no usage, cost 0.000129 USD",
        "TTS fake-tts: 62 characters (source: pipeline), cost 0.001860 USD",
        "Total usage: 2.400 s of STT audio, 65 LLM prompt tokens, 32 LLM completion tokens, 62 TTS characters",
        "Total cost: 0.002229 USD",
        "Cost for each minute: 0.023259 USD",
      ].join("\n"),
    );

    // The default table has no entry for the fake adapters: the cost is unknown.
    const defaultReport = buildCallCostReport(repo, SESSION_ID, loadPriceTable());
    expect(defaultReport).not.toBeNull();
    if (defaultReport === null) return;
    expect(defaultReport.cost.totalUsd).toBeNull();
    expect(defaultReport.cost.usdPerMinute).toBeNull();
    const defaultLines = renderCallCostText(defaultReport).split("\n");
    expect(defaultLines).toContain("Total cost: unknown");
    expect(defaultLines).toContain("Cost for each minute: unknown");
    expect(defaultLines).toContain(
      "STT fake-stt: 2.400 s of audio (source: pipeline), cost unknown (no price entry)",
    );
    const defaultTotalUsage = defaultLines.indexOf(
      "Total usage: 2.400 s of STT audio, 65 LLM prompt tokens, 32 LLM completion tokens, 62 TTS characters",
    );
    expect(defaultTotalUsage).toBeGreaterThan(-1);
    expect(defaultLines[defaultTotalUsage + 1]).toBe("Total cost: unknown");
  });

  it("gives null for a session that is not in the database", () => {
    handle = openDatabase(":memory:");
    const repo = new TurnRepository(handle.db);
    expect(buildCallCostReport(repo, "no-such-session", TEST_PRICE_TABLE)).toBeNull();
  });
});
