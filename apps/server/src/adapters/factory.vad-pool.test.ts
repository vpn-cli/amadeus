// Locked test of subtask S2 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// Each test that starts a pool closes it with prepared.close() before the test ends: a process that ends
// while a worker runs an inference can crash (see the comment above close() in vad/silero-pool.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { type Mock, describe, expect, it, vi } from "vitest";
import { TurnTimer } from "../metrics/turn-timer.js";
import { SystemClock } from "../runtime/clock.js";
import { SessionRuntime } from "../runtime/session-runtime.js";
import { NodeTimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore } from "../runtime/turn-store.js";
import { type AdapterFactoryContext, type PreparedAgentAdapters, prepareAgentAdapters } from "./factory.js";
import type { VadSegmentEvent } from "./types.js";
import { SileroPoolVadSegmenterAdapter, SileroWorkerPool, createSileroWorker } from "./vad/silero-pool.js";
import { SileroModelCache, SileroVadSegmenterAdapter } from "./vad/silero.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SPEECH_NORMAL = path.resolve(__dirname, "../../../../fixtures/audio/speech-normal.wav");
const REAL_WORKER_TEST_MS = 60_000;

type PoolWorker = ReturnType<typeof createSileroWorker>;

function speechPcm(): Uint8Array {
  const wav = parseWav(new Uint8Array(readFileSync(SPEECH_NORMAL)));
  const pcm = new Uint8Array(wav.samples.length * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < wav.samples.length; i += 1) view.setInt16(i * 2, wav.samples[i] ?? 0, true);
  return pcm;
}

interface LogEntry {
  readonly level: "info" | "warn";
  readonly obj: unknown;
  readonly msg: string | undefined;
}

function createLogger(): { readonly logger: FastifyBaseLogger; readonly messages: (msg: string) => LogEntry[] } {
  const entries: LogEntry[] = [];
  const logger = {
    level: "info",
    child: () => logger,
    trace: () => {},
    debug: () => {},
    info: (obj: unknown, msg?: string) => {
      entries.push({ level: "info", obj, msg });
    },
    warn: (obj: unknown, msg?: string) => {
      entries.push({ level: "warn", obj, msg });
    },
    error: () => {},
    fatal: () => {},
  } as unknown as FastifyBaseLogger;
  return { logger, messages: (msg) => entries.filter((entry) => entry.msg === msg) };
}

/** createSileroPool with real worker threads. workers holds each worker that a pool started. */
function poolSpy(): {
  readonly workers: PoolWorker[];
  readonly createSileroPool: Mock<(size: number) => SileroWorkerPool>;
} {
  const workers: PoolWorker[] = [];
  const createSileroPool = vi.fn<(size: number) => SileroWorkerPool>(
    (size) =>
      new SileroWorkerPool({
        size,
        createWorker: (file, data) => {
          const worker = createSileroWorker(file, data);
          workers.push(worker);
          return worker;
        },
      }),
  );
  return { workers, createSileroPool };
}

function contextOf(prepared: PreparedAgentAdapters, sessionId = "s-pool"): AdapterFactoryContext {
  return {
    sessionId,
    clock: new SystemClock(),
    scheduler: new NodeTimerScheduler(),
    config: prepared.sessionConfig,
  };
}

describe("VAD_WORKERS in prepareAgentAdapters", () => {
  it("uses the main-thread adapter and starts no pool when VAD_WORKERS is absent or 0", async () => {
    const envs: ReadonlyArray<Record<string, string>> = [
      { VAD_PROVIDER: "silero" },
      { VAD_PROVIDER: "silero", VAD_WORKERS: "0" },
    ];
    for (const env of envs) {
      const { createSileroPool } = poolSpy();
      const { logger, messages } = createLogger();
      const prepared = prepareAgentAdapters({ env, createSileroPool, logger });
      try {
        expect(prepared.vadWorkers).toBe(0);
        expect(prepared.createAdapters(contextOf(prepared)).vadAdapter).toBeInstanceOf(SileroVadSegmenterAdapter);
        expect(createSileroPool).not.toHaveBeenCalled();
        expect(messages("vad_worker_pool_on")).toEqual([]);
      } finally {
        await prepared.close();
      }
      expect(messages("vad_worker_pool_closed")).toEqual([]);
    }
  });

  it("uses the pool adapter for VAD_WORKERS=2, and starts no thread before preloadModels()", async () => {
    const { workers, createSileroPool } = poolSpy();
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({ env: { VAD_PROVIDER: "silero", VAD_WORKERS: "2" }, createSileroPool, logger });
    try {
      expect(prepared.vadWorkers).toBe(2);
      const first = prepared.createAdapters(contextOf(prepared, "s-1")).vadAdapter;
      const second = prepared.createAdapters(contextOf(prepared, "s-2")).vadAdapter;
      expect(first).toBeInstanceOf(SileroPoolVadSegmenterAdapter);
      expect(second).toBeInstanceOf(SileroPoolVadSegmenterAdapter);
      expect(createSileroPool).toHaveBeenCalledTimes(1);
      expect(createSileroPool).toHaveBeenCalledWith(2);
      expect(workers).toHaveLength(0);
      const on = messages("vad_worker_pool_on");
      expect(on.map((entry) => entry.level)).toEqual(["info"]);
      expect(on.map((entry) => entry.obj)).toEqual([{ workers: 2 }]);
    } finally {
      await prepared.close();
    }
  });

  it(
    "starts the workers in preloadModels() and loads no model on the main thread",
    async () => {
      const { workers, createSileroPool } = poolSpy();
      const loads: string[] = [];
      const sileroModelCache = new SileroModelCache(async (modelPath) => {
        loads.push(modelPath);
        throw new Error("the main thread must not load the model");
      });
      const prepared = prepareAgentAdapters({
        env: { VAD_PROVIDER: "silero", VAD_WORKERS: "2" },
        sileroModelCache,
        createSileroPool,
      });
      try {
        await expect(prepared.preloadModels()).resolves.toEqual(["silero-vad"]);
        expect(workers).toHaveLength(2);
        expect(loads).toEqual([]);

        const vad = await prepared.createAdapters(contextOf(prepared)).vadAdapter.open();
        await vad.close();
        expect(workers).toHaveLength(2);
        expect(loads).toEqual([]);
      } finally {
        await prepared.close();
      }
    },
    REAL_WORKER_TEST_MS,
  );

  it(
    "gives the same segment events with VAD_WORKERS=1 as with VAD_WORKERS=0 for speech-normal.wav",
    async () => {
      const pcm = speechPcm();
      const frames = Math.floor(pcm.byteLength / MIC_FRAME_BYTES);
      const eventsOf = async (vadWorkers: string): Promise<VadSegmentEvent[]> => {
        const prepared = prepareAgentAdapters({ env: { VAD_PROVIDER: "silero", VAD_WORKERS: vadWorkers } });
        try {
          expect(prepared.vadWorkers).toBe(Number(vadWorkers));
          await prepared.preloadModels();
          const vad = await prepared.createAdapters(contextOf(prepared)).vadAdapter.open();
          const events: VadSegmentEvent[] = [];
          for (let seq = 0; seq < frames; seq += 1) {
            events.push(...(await vad.feedFrame(pcm.subarray(seq * MIC_FRAME_BYTES, (seq + 1) * MIC_FRAME_BYTES), seq)));
          }
          await vad.close();
          return events;
        } finally {
          await prepared.close();
        }
      };
      const mainThread = await eventsOf("0");
      const pooled = await eventsOf("1");
      expect(mainThread.length).toBeGreaterThan(0);
      expect(pooled).toEqual(mainThread);
    },
    REAL_WORKER_TEST_MS,
  );

  it(
    "completes a turn when VAD_WORKERS=1 runs with the fake STT, LLM and TTS",
    async () => {
      const pcm = speechPcm();
      const prepared = prepareAgentAdapters({
        env: { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", VAD_WORKERS: "1" },
      });
      const clock = new SystemClock();
      const scheduler = new NodeTimerScheduler();
      const turnStore = new InMemoryTurnStore();
      let runtime: SessionRuntime | undefined;
      try {
        expect(prepared.vadWorkers).toBe(1);
        await expect(prepared.preloadModels()).resolves.toEqual(["silero-vad"]);
        const bundle = prepared.createAdapters({
          sessionId: "s-pool-fake-stt",
          clock,
          scheduler,
          config: prepared.sessionConfig,
        });
        expect(bundle.vadAdapter).toBeInstanceOf(SileroPoolVadSegmenterAdapter);

        const sentAudioEndTurnIds: number[] = [];
        const logger = {
          level: "silent",
          child: () => logger,
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
        } as unknown as FastifyBaseLogger;

        const created: SessionRuntime = new SessionRuntime({
          sessionId: "s-pool-fake-stt",
          config: prepared.sessionConfig,
          clock,
          scheduler,
          logger,
          vadAdapter: bundle.vadAdapter,
          sttAdapter: bundle.sttAdapter,
          llmAdapters: bundle.llmAdapters,
          ttsAdapter: bundle.ttsAdapter,
          toolExecutor: bundle.toolExecutor,
          clipSource: bundle.clipSource!,
          turnStore,
          turnTimer: new TurnTimer(),
          transport: {
            sendJson: (ev) => {
              if (ev.type === "agent_audio_end") {
                sentAudioEndTurnIds.push(ev.turn_id);
                created.handlePlaybackDone(ev.turn_id, ev.total_bytes / 48);
              }
            },
            sendBinary: () => {},
            close: () => {},
            getBufferedAmount: () => 0,
          },
        });
        runtime = created;

        created.startSession("UTC", 1);
        const waitUntil = async (pred: () => boolean, timeoutMs = 10_000): Promise<void> => {
          const start = Date.now();
          while (!pred()) {
            if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
            await new Promise((r) => setTimeout(r, 10));
          }
        };
        await waitUntil(() => created.state.state === "LISTENING");

        // Frames 0..240 (0..4800 ms) hold utterance 1 (1619..3950 ms) and the 576 ms of VAD end silence.
        for (let seq = 0; seq < 240; seq += 1) {
          created.handleMicFrame(pcm.subarray(seq * MIC_FRAME_BYTES, (seq + 1) * MIC_FRAME_BYTES));
          await new Promise((r) => setTimeout(r, 2));
        }

        await waitUntil(() => turnStore.metrics.length === 1);
        expect(sentAudioEndTurnIds).toHaveLength(1);
        expect(turnStore.turns.some((t) => t.role === "user" && t.text === "Hello.")).toBe(true);
        expect(turnStore.metrics[0]?.outcome).toBe("ok");
      } finally {
        runtime?.close();
        await prepared.close();
      }
    },
    REAL_WORKER_TEST_MS,
  );

  it(
    "stops the workers on close(), and close() with no pool resolves",
    async () => {
      const { workers, createSileroPool } = poolSpy();
      const { logger, messages } = createLogger();
      const prepared = prepareAgentAdapters({
        env: { VAD_PROVIDER: "silero", VAD_WORKERS: "2" },
        createSileroPool,
        logger,
      });
      let exits = 0;
      try {
        await prepared.preloadModels();
        expect(workers).toHaveLength(2);
        for (const worker of workers) worker.once("exit", () => (exits += 1));
        const vadAdapter = prepared.createAdapters(contextOf(prepared)).vadAdapter;

        await prepared.close();
        expect(exits).toBe(2);
        const closed = messages("vad_worker_pool_closed");
        expect(closed.map((entry) => entry.level)).toEqual(["info"]);
        expect(closed.map((entry) => entry.obj)).toEqual([{ workers: 2 }]);
        await expect(vadAdapter.open()).rejects.toMatchObject({ stage: "vad", code: "vad_open_failed" });
        await expect(prepared.close()).resolves.toBeUndefined();
        expect(workers).toHaveLength(2);
      } finally {
        await prepared.close();
      }

      for (const env of [{ VAD_PROVIDER: "silero" }, { VAD_PROVIDER: "fake" }, {}]) {
        const other = createLogger();
        const noPool = prepareAgentAdapters({ env, logger: other.logger });
        await expect(noPool.close()).resolves.toBeUndefined();
        await expect(noPool.close()).resolves.toBeUndefined();
        expect(other.messages("vad_worker_pool_closed")).toEqual([]);
      }
    },
    REAL_WORKER_TEST_MS,
  );

  it("ignores VAD_WORKERS with a warning when the VAD provider is fake", async () => {
    const { workers, createSileroPool } = poolSpy();
    const { logger, messages } = createLogger();
    const prepared = prepareAgentAdapters({ env: { VAD_WORKERS: "2" }, createSileroPool, logger });
    try {
      expect(prepared.selection.vad).toBe("fake");
      expect(prepared.vadWorkers).toBe(0);
      const warn = messages("vad_workers_need_silero");
      expect(warn.map((entry) => entry.level)).toEqual(["warn"]);
      expect(warn.map((entry) => entry.obj)).toEqual([{ vad: "fake", workers: 2 }]);
      expect(messages("vad_worker_pool_on")).toEqual([]);
      expect(createSileroPool).not.toHaveBeenCalled();
      await expect(prepared.preloadModels()).resolves.toEqual([]);
      expect(workers).toHaveLength(0);
    } finally {
      await prepared.close();
    }
  });

  it("throws at prepareAgentAdapters for a wrong VAD_WORKERS value", () => {
    expect(() => prepareAgentAdapters({ env: { VAD_WORKERS: "many" } })).toThrow(/VAD_WORKERS/);
    expect(() => prepareAgentAdapters({ env: { VAD_PROVIDER: "silero", VAD_WORKERS: "17" } })).toThrow(/VAD_WORKERS/);
  });
});
