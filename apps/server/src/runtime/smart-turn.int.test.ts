// Integration test of the Smart Turn adapter in the runtime (run 20261228-1511-smartturn, subtask S4).
// It replays fixtures/audio/speech-normal.wav as 640 B frames, then 150 frames of silence, through the
// real SessionRuntime with the real Silero VAD, fake STT, LLM and TTS adapters and the default policy.
// The detector and the VAD of turnDetection come from prepareAgentAdapters with TURN_DETECTOR "smart-turn".
// The count of user turns is compared with the same replay with TURN_DETECTOR "off".
//
// Forms:
// - A: a fake runner (probability 0.9) in the real worker code on fake ports. It always runs.
// - A2: a fake worker that stops at the first score request (exitAtRun 1). It always runs.
// - A3: no model file. It always runs.
// - B: the real model file and the real worker thread. It skips when the file is absent.
//
// The clock is virtual. After each frame, the test waits for each pending VAD probability and each
// pending score call, so the virtual time limit of a score call does not fire during a real run.
// Each test gives an env object. No test changes the variable SMART_TURN_MODEL_PATH of the process.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseWav } from "@amadeus/audio";
import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import {
  createFakeSmartTurnWorkers,
  fakeSmartTurnRunner,
  type FakeSmartTurnWorkers,
} from "../adapters/fakes/fake-smart-turn-worker.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import {
  loadSmartTurnModelPath,
  prepareAgentAdapters,
  type PreparedAgentAdapters,
} from "../adapters/factory.js";
import { SMART_TURN_DOWNLOAD_COMMAND, SMART_TURN_REPO_ROOT } from "../adapters/turn-detector/smart-turn-files.js";
import { SmartTurnWorkerHost } from "../adapters/turn-detector/smart-turn-host.js";
import type {
  TurnDetectorAdapter,
  TurnDetectorSession,
  VadAdapter,
  VadSegmenter,
  VadSegmenterAdapter,
} from "../adapters/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { DEFAULT_TURN_POLICY_CONFIG } from "../vad/turn-policy.js";
import { VirtualClock } from "./clock.js";
import { SessionRuntime, type SessionTransport } from "./session-runtime.js";
import { VirtualTimerScheduler } from "./timers.js";
import { InMemoryTurnStore } from "./turn-store.js";

const SPEECH_NORMAL_WAV = path.join(SMART_TURN_REPO_ROOT, "fixtures", "audio", "speech-normal.wav");
const FRAME_BYTES = 640;
const SILENCE_FRAMES = 150;
const FAKE_FORM_TEST_MS = 180_000;
const REAL_MODEL_TEST_MS = 240_000;

/** The model file of form B. A test never changes the variable. */
const MODEL_PATH = loadSmartTurnModelPath();
const MODEL_ABSENT = !existsSync(MODEL_PATH);

const tempDir = mkdtempSync(path.join(os.tmpdir(), "smart-turn-int-"));
/** A small file in place of the model: the fake worker loads no model, but the host examines the file. */
const FAKE_MODEL_PATH = path.join(tempDir, "fake-smart-turn.onnx");
const FAKE_MODEL_BYTES = Buffer.from("fake Smart Turn model for the integration test\n", "utf8");
writeFileSync(FAKE_MODEL_PATH, FAKE_MODEL_BYTES);
const FAKE_EXPECTED = {
  bytes: FAKE_MODEL_BYTES.byteLength,
  sha256: createHash("sha256").update(FAKE_MODEL_BYTES).digest("hex"),
};
const ABSENT_MODEL_PATH = path.join(tempDir, "absent", "smart-turn-v3.2-cpu.onnx");

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

interface LogLine {
  readonly level: string;
  readonly msg: string;
  readonly obj: unknown;
}

function createTestLogger(lines: LogLine[]): FastifyBaseLogger {
  const noop = (): void => {};
  const capture =
    (level: string) =>
    (obj: unknown, msg?: string): void => {
      lines.push({ level, msg: msg ?? "", obj });
    };
  const make = (): FastifyBaseLogger =>
    ({
      level: "debug",
      debug: noop,
      info: capture("info"),
      warn: capture("warn"),
      error: capture("error"),
      fatal: noop,
      trace: noop,
      silent: noop,
      child: () => make(),
    }) as unknown as FastifyBaseLogger;
  return make();
}

/** The frames of speech-normal.wav (640 B PCM16LE each), then 150 frames of silence. */
function replayFrames(): Uint8Array[] {
  const wav = parseWav(new Uint8Array(readFileSync(SPEECH_NORMAL_WAV)));
  expect(wav.format).toBe("pcm16");
  expect(wav.sampleRate).toBe(16_000);
  expect(wav.channels).toBe(1);
  const samples = wav.samples as Int16Array;
  const frameSamples = FRAME_BYTES / 2;
  const frames: Uint8Array[] = [];
  for (let first = 0; first + frameSamples <= samples.length; first += frameSamples) {
    const bytes = new Uint8Array(FRAME_BYTES);
    const view = new DataView(bytes.buffer);
    for (let j = 0; j < frameSamples; j += 1) view.setInt16(2 * j, samples[first + j] ?? 0, true);
    frames.push(bytes);
  }
  for (let i = 0; i < SILENCE_FRAMES; i += 1) frames.push(new Uint8Array(FRAME_BYTES));
  return frames;
}

const FRAMES = replayFrames();

async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** The promises of the VAD and of the detector that have not settled. */
class PendingWork {
  readonly #pending = new Set<Promise<unknown>>();

  track<T>(value: Promise<T>): Promise<T> {
    const settled = value.then(
      () => undefined,
      () => undefined,
    );
    this.#pending.add(settled);
    void settled.then(() => this.#pending.delete(settled));
    return value;
  }

  /** Waits until no tracked promise is pending, also for promises that start in the wait. */
  async settle(): Promise<void> {
    for (;;) {
      await flushMicrotasks();
      if (this.#pending.size === 0) {
        await nextMacrotask();
        await flushMicrotasks();
        if (this.#pending.size === 0) return;
      }
      await Promise.all([...this.#pending]);
    }
  }
}

function trackedVadAdapter(inner: VadAdapter, pending: PendingWork): VadAdapter {
  return {
    name: inner.name,
    open: async () => {
      const session = await pending.track(inner.open());
      return {
        probability: (window512) => pending.track(session.probability(window512)),
        reset: () => session.reset(),
        close: () => session.close(),
      };
    },
  };
}

function trackedSegmenterAdapter(inner: VadSegmenterAdapter, pending: PendingWork): VadSegmenterAdapter {
  return {
    name: inner.name,
    open: async (): Promise<VadSegmenter> => {
      const segmenter = await pending.track(inner.open());
      return {
        feedFrame: (frame, seq) => {
          const result = segmenter.feedFrame(frame, seq);
          return result instanceof Promise ? pending.track(result) : result;
        },
        reset: () => segmenter.reset(),
        close: () => segmenter.close(),
      };
    },
  };
}

function trackedDetector(inner: TurnDetectorAdapter, pending: PendingWork): TurnDetectorAdapter {
  return {
    name: inner.name,
    capabilities: inner.capabilities,
    open: async (): Promise<TurnDetectorSession> => {
      const session = await pending.track(inner.open());
      return {
        startTurn: (turnId) => session.startTurn(turnId),
        push: (frame) => session.push?.(frame),
        score: (input, signal) => pending.track(session.score(input, signal)),
        close: () => session.close(),
      };
    },
  };
}

/** A virtual scheduler that fires the timers with the real work of the VAD and the detector settled. */
async function advanceVirtual(scheduler: VirtualTimerScheduler, totalMs: number, pending: PendingWork): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(10, remaining);
    scheduler.advanceBy(step);
    await pending.settle();
    remaining -= step;
  }
}

interface ReplayResult {
  readonly userTurnIds: readonly number[];
  readonly turnDetectorCalls: readonly number[];
  readonly detectorErrors: number;
  readonly warnLines: number;
  readonly logs: readonly LogLine[];
}

/** 1 call: the replay of speech-normal.wav through a new SessionRuntime with the adapters of prepared. */
async function replayCall(prepared: PreparedAgentAdapters, sessionId: string): Promise<ReplayResult> {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const pending = new PendingWork();
  const sentJson: ServerJsonEvent[] = [];
  const logs: LogLine[] = [];
  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: () => {},
    close: () => {},
    ping: () => {},
    getBufferedAmount: () => 0,
  };
  const config = { ...DEFAULT_SESSION_CONFIG, llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!] };
  const bundle = prepared.createAdapters({ sessionId, clock, scheduler, config });
  const td = bundle.turnDetection;
  const turnStore = new InMemoryTurnStore();
  const turnTimer = new TurnTimer();
  const replies = Array.from({ length: 20 }, (_, i) => ({ kind: "reply" as const, text: `Reply number ${i + 1}.`, latencyMs: 5 }));
  const rt = new SessionRuntime({
    sessionId,
    config,
    clock,
    scheduler,
    logger: createTestLogger(logs),
    vadAdapter: trackedSegmenterAdapter(bundle.vadAdapter, pending),
    sttAdapter: new FakeSttAdapter({ scheduler, defaultText: "Hello.", defaultLatencyMs: 5 }),
    llmAdapters: [new FakeLlmAdapter({ scheduler, responses: replies })],
    ttsAdapter: new FakeTtsAdapter({ scheduler }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer,
    transport,
    ...(td !== undefined
      ? {
          turnDetection: {
            ...td,
            vadAdapter: trackedVadAdapter(td.vadAdapter, pending),
            detector: trackedDetector(td.detector, pending),
          },
        }
      : {}),
  });

  rt.startSession("UTC", 1);
  // The open of the VAD and of the detector does real I/O. Wait in real time for session_ready.
  const readyBy = Date.now() + 60_000;
  while (!sentJson.some((ev) => ev.type === "session_ready")) {
    expect(Date.now()).toBeLessThan(readyBy);
    await pending.settle();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const acked = new Set<number>();
  const ackPlayback = (): void => {
    for (const ev of sentJson) {
      if (ev.type === "agent_audio_end" && !acked.has(ev.turn_id)) {
        acked.add(ev.turn_id);
        rt.handlePlaybackDone(ev.turn_id, Math.round(ev.total_bytes / 48));
      }
    }
  };
  for (const frame of FRAMES) {
    await advanceVirtual(scheduler, 20, pending);
    rt.handleMicFrame(frame);
    await pending.settle();
    ackPlayback();
  }
  await advanceVirtual(scheduler, 1500, pending);
  ackPlayback();
  await pending.settle();

  rt.close();
  await advanceVirtual(scheduler, 100, pending);

  const userTurnIds = turnStore.turns.filter((turn) => turn.role === "user").map((turn) => turn.turnId);
  return {
    userTurnIds,
    turnDetectorCalls: userTurnIds.map((id) => turnTimer.getMarks(id)?.turnDetectorCalls ?? 0),
    detectorErrors: turnStore.errors.filter((e) => e.code === "turn_detector_error").length,
    warnLines: logs.filter((line) => line.level === "warn" && line.msg === "turn_detector_error").length,
    logs,
  };
}

const SMART_TURN_ENV = { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", TURN_DETECTOR: "smart-turn" } as const;

/** The count of user turns of the replay with TURN_DETECTOR "off" (computed 1 time). */
let offCount: Promise<number> | null = null;
function userTurnsWithOff(): Promise<number> {
  offCount ??= (async () => {
    const prepared = prepareAgentAdapters({ env: { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", TURN_DETECTOR: "off" } });
    try {
      expect(prepared.turnDetector).toBe("off");
      const result = await replayCall(prepared, "sess-smart-turn-off");
      expect(result.detectorErrors).toBe(0);
      return result.userTurnIds.length;
    } finally {
      await prepared.close();
    }
  })();
  return offCount;
}

function fakeHostFactory(workers: FakeSmartTurnWorkers): {
  readonly create: (modelPath: string) => SmartTurnWorkerHost;
  readonly hosts: SmartTurnWorkerHost[];
} {
  const hosts: SmartTurnWorkerHost[] = [];
  return {
    hosts,
    create: (modelPath) => {
      const host = new SmartTurnWorkerHost({ modelPath, expected: FAKE_EXPECTED, createWorker: workers.createWorker });
      hosts.push(host);
      return host;
    },
  };
}

/** The assertions of forms A and B: score marks in each user turn, no detector error, the turn count of off. */
async function expectScoredReplay(result: ReplayResult): Promise<void> {
  const off = await userTurnsWithOff();
  // speech-normal.labels.txt has 4 user turns.
  expect(off).toBe(4);
  expect(result.userTurnIds).toHaveLength(off);
  for (const calls of result.turnDetectorCalls) {
    expect(calls).toBeGreaterThanOrEqual(1);
  }
  expect(result.detectorErrors).toBe(0);
  expect(result.warnLines).toBe(0);
}

describe("TURN_DETECTOR=smart-turn in the runtime: replay of speech-normal.wav with the real Silero VAD", () => {
  it(
    "form A (fake runner, probability 0.9): each user turn has score marks, no turn_detector_error, the user turn count of off",
    async () => {
      const workers = createFakeSmartTurnWorkers({ runner: fakeSmartTurnRunner({ probability: 0.9 }) });
      const factory = fakeHostFactory(workers);
      const prepared = prepareAgentAdapters({
        env: { ...SMART_TURN_ENV, SMART_TURN_MODEL_PATH: FAKE_MODEL_PATH },
        createSmartTurnHost: factory.create,
      });
      try {
        expect(prepared.turnDetector).toBe("smart-turn");
        expect(factory.hosts).toHaveLength(1);
        const result = await replayCall(prepared, "sess-smart-turn-a");
        await expectScoredReplay(result);
        expect(workers.handles).toHaveLength(1);
      } finally {
        await prepared.close();
      }
      expect(factory.hosts[0]!.stats.workerAlive).toBe(false);
    },
    FAKE_FORM_TEST_MS,
  );

  it(
    "form A2 (the worker stops at the first score request): 1 turn_detector_error and 1 warn line, then a second call starts a new worker",
    async () => {
      const workers = createFakeSmartTurnWorkers({
        runner: fakeSmartTurnRunner({ probability: 0.9 }),
        exitAtRun: 1,
      });
      const factory = fakeHostFactory(workers);
      const prepared = prepareAgentAdapters({
        env: { ...SMART_TURN_ENV, SMART_TURN_MODEL_PATH: FAKE_MODEL_PATH },
        createSmartTurnHost: factory.create,
      });
      try {
        const first = await replayCall(prepared, "sess-smart-turn-a2-1");
        expect(first.detectorErrors).toBe(1);
        expect(first.warnLines).toBe(1);
        expect(workers.handles).toHaveLength(1);
        expect(workers.handles[0]!.exited).toBe(true);
        // The call did not stop: the user turns continue with the fixed wait.
        expect(first.userTurnIds.length).toBe(await userTurnsWithOff());

        const second = await replayCall(prepared, "sess-smart-turn-a2-2");
        expect(workers.handles).toHaveLength(2);
        expect(factory.hosts).toHaveLength(1);
        await expectScoredReplay(second);
      } finally {
        await prepared.close();
      }
    },
    FAKE_FORM_TEST_MS,
  );

  it(
    "form A3 (no model file): each of 2 calls gets exactly 1 turn_detector_error and the user turn count of off",
    async () => {
      const lines: LogLine[] = [];
      const prepared = prepareAgentAdapters({
        env: { ...SMART_TURN_ENV, SMART_TURN_MODEL_PATH: ABSENT_MODEL_PATH },
        logger: createTestLogger(lines),
      });
      try {
        expect(prepared.turnDetector).toBe("smart-turn");
        expect(lines.filter((line) => line.msg === "smart_turn_model_missing")).toHaveLength(1);
        const off = await userTurnsWithOff();
        for (const id of ["sess-smart-turn-a3-1", "sess-smart-turn-a3-2"]) {
          const result = await replayCall(prepared, id);
          expect(result.detectorErrors).toBe(1);
          expect(result.warnLines).toBe(1);
          expect(result.userTurnIds).toHaveLength(off);
        }
      } finally {
        await prepared.close();
      }
    },
    FAKE_FORM_TEST_MS,
  );

  it("form A uses the default policy and the default time limit", () => {
    const prepared = prepareAgentAdapters({
      env: { ...SMART_TURN_ENV, SMART_TURN_MODEL_PATH: ABSENT_MODEL_PATH },
    });
    try {
      const td = prepared.createAdapters({
        sessionId: "sess-smart-turn-policy",
        clock: new VirtualClock(),
        scheduler: new VirtualTimerScheduler(new VirtualClock()),
        config: prepared.sessionConfig,
      }).turnDetection;
      expect(td?.policy).toEqual(DEFAULT_TURN_POLICY_CONFIG);
      expect(td?.scoreTimeoutMs).toBe(300);
      expect(td?.detector.name).toBe("smart-turn");
    } finally {
      void prepared.close();
    }
  });
});

describe.skipIf(MODEL_ABSENT)(
  `form B: TURN_DETECTOR=smart-turn with the real model file ${MODEL_PATH} (with no file these tests skip; download it with "${SMART_TURN_DOWNLOAD_COMMAND}")`,
  () => {
    it(
      "the real worker: each user turn of speech-normal.wav has score marks, no turn_detector_error, the user turn count of off",
      async () => {
        const prepared = prepareAgentAdapters({ env: { ...SMART_TURN_ENV, SMART_TURN_MODEL_PATH: MODEL_PATH } });
        try {
          expect(prepared.turnDetector).toBe("smart-turn");
          const result = await replayCall(prepared, "sess-smart-turn-b");
          await expectScoredReplay(result);
        } finally {
          await prepared.close();
        }
      },
      REAL_MODEL_TEST_MS,
    );

    it(
      "the real worker: a second call on the same host gets score marks and no turn_detector_error",
      async () => {
        const prepared = prepareAgentAdapters({ env: { ...SMART_TURN_ENV, SMART_TURN_MODEL_PATH: MODEL_PATH } });
        try {
          const first = await replayCall(prepared, "sess-smart-turn-b-1");
          const second = await replayCall(prepared, "sess-smart-turn-b-2");
          expect(first.detectorErrors + second.detectorErrors).toBe(0);
          expect(second.turnDetectorCalls.every((calls) => calls >= 1)).toBe(true);
          expect(second.userTurnIds).toHaveLength(first.userTurnIds.length);
        } finally {
          await prepared.close();
        }
      },
      REAL_MODEL_TEST_MS,
    );
  },
);
