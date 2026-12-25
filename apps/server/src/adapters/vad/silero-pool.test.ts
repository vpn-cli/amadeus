// Locked test of subtask S1 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// The tests use the real worker file, the real Silero model and real worker threads, except where a
// test name says "fake": there a fake handle (an EventEmitter) takes the place of the worker thread.
// Each pool of this file is closed with pool.close() before the file ends: a process that ends while a
// worker runs an inference can crash (see the comment above close() in silero-pool.ts).
// A real worker is stopped only with the message type "bogus" (rule W8), never with terminate() while
// requests are in flight.
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { parseWav } from "@amadeus/audio";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AdapterError,
  type VadSegmentEvent,
  type VadSegmenter,
  type VadSession,
} from "../types.js";
import {
  DEFAULT_POOL_CLOSE_TIMEOUT_MS,
  MAX_SILERO_WORKERS,
  SILERO_WORKER_FILE,
  SileroPoolVadSegmenterAdapter,
  SileroWorkerPool,
  type SileroWorkerHandle,
} from "./silero-pool.js";
import {
  DEFAULT_SILERO_MODEL_PATH,
  SileroVadAdapter,
  SileroVadSegmenterAdapter,
} from "./silero.js";
import type {
  SileroWorkerData,
  SileroWorkerReply,
  SileroWorkerRequest,
} from "./silero-worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures/audio");
const REAL_WORKER_TEST_MS = 60_000;

/** Each WAV file below fixtures/audio, as a path relative to that folder with / separators. */
const WAV_FILES: readonly string[] = readdirSync(FIXTURES_DIR, { recursive: true, encoding: "utf8" })
  .map((name) => name.replace(/\\/g, "/"))
  .filter((name) => name.endsWith(".wav"))
  .sort();

function samplesOf(relativePath: string): Int16Array {
  const wav = parseWav(new Uint8Array(readFileSync(path.join(FIXTURES_DIR, relativePath))));
  return Int16Array.from(wav.samples);
}

/** Each full window of 512 samples of the file, with the value sample / 32768. */
function windowsOf(relativePath: string): Float32Array[] {
  const samples = samplesOf(relativePath);
  const windows: Float32Array[] = [];
  for (let start = 0; start + 512 <= samples.length; start += 512) {
    const window = new Float32Array(512);
    for (let i = 0; i < 512; i += 1) {
      window[i] = (samples[start + i] ?? 0) / 32768;
    }
    windows.push(window);
  }
  return windows;
}

/** The file as PCM16LE bytes, for feedFrame. */
function pcmOf(relativePath: string): Uint8Array {
  const samples = samplesOf(relativePath);
  const pcm = new Uint8Array(samples.length * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i] ?? 0, true);
  }
  return pcm;
}

function frameAt(pcm: Uint8Array, seq: number): Uint8Array {
  const count = Math.floor(pcm.byteLength / MIC_FRAME_BYTES);
  const index = seq % count;
  return pcm.slice(index * MIC_FRAME_BYTES, (index + 1) * MIC_FRAME_BYTES);
}

/** The probabilities of a main-thread session (SileroVadAdapter), one window at a time. */
async function mainThreadProbabilities(windows: readonly Float32Array[]): Promise<number[]> {
  const session = await new SileroVadAdapter().open();
  const out: number[] = [];
  for (const window of windows) {
    out.push(await session.probability(window));
  }
  await session.close();
  return out;
}

/**
 * The probabilities of a pool session. All calls start with no wait. One buffer holds each window in turn,
 * so the pool must copy the window in probability() (rule P4d).
 */
function poolProbabilities(session: VadSession, windows: readonly Float32Array[]): Promise<number[]> {
  const buffer = new Float32Array(512);
  const pending: Promise<number>[] = [];
  for (const window of windows) {
    buffer.set(window);
    pending.push(session.probability(buffer));
  }
  buffer.fill(0.5);
  return Promise.all(pending);
}

function expectWorkerStopped(reason: unknown): void {
  expect(reason).toBeInstanceOf(AdapterError);
  expect(reason).toMatchObject({ stage: "vad", code: "vad_error", retryable: false });
}

function rejectionsOf<T>(results: readonly PromiseSettledResult<T>[]): unknown[] {
  return results.filter((result) => result.status === "rejected").map((result) => result.reason as unknown);
}

/** Real worker threads, with the handles that the pool got from createWorker. */
function realWorkers(): {
  readonly handles: Worker[];
  readonly createWorker: (file: string, data: SileroWorkerData) => SileroWorkerHandle;
} {
  const handles: Worker[] = [];
  return {
    handles,
    createWorker: (file, data) => {
      const worker = new Worker(file, { workerData: data });
      handles.push(worker);
      return worker;
    },
  };
}

function exitOf(worker: Worker): Promise<number> {
  return new Promise((resolve) => worker.once("exit", resolve));
}

let nextFakeThreadId = 9000;

/** A fake worker handle. It replies to the messages of the protocol of silero-worker.ts with no thread. */
class FakeWorker extends EventEmitter {
  readonly threadId = nextFakeThreadId++;
  readonly posted: SileroWorkerRequest[] = [];
  readonly sessions = new Set<number>();
  readonly exitOnShutdown: boolean;
  exited = false;
  readonly terminate = vi.fn(async (): Promise<number> => {
    this.exitWith(1);
    return 1;
  });

  constructor(options: { readonly exitOnShutdown?: boolean } = {}) {
    super();
    this.exitOnShutdown = options.exitOnShutdown ?? true;
    setImmediate(() => this.reply({ type: "ready" }));
  }

  postMessage(message: SileroWorkerRequest): void {
    this.posted.push(message);
    if (this.exited) return;
    switch (message.type) {
      case "infer":
        this.sessions.add(message.sessionId);
        setImmediate(() => this.reply({ type: "result", requestId: message.requestId, probability: 0.25 }));
        break;
      case "close":
        this.sessions.delete(message.sessionId);
        break;
      case "stats":
        setImmediate(() => this.reply({ type: "stats", requestId: message.requestId, sessions: this.sessions.size }));
        break;
      case "shutdown":
        if (this.exitOnShutdown) setImmediate(() => this.exitWith(0));
        break;
      default:
        break;
    }
  }

  posts(type: SileroWorkerRequest["type"]): number {
    return this.posted.filter((message) => message.type === type).length;
  }

  private reply(message: SileroWorkerReply): void {
    if (!this.exited) this.emit("message", message);
  }

  private exitWith(code: number): void {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", code);
  }
}

/** Each pool of a test. afterAll closes them again, also after a failed assertion. close() is idempotent. */
const pools: SileroWorkerPool[] = [];
function track(pool: SileroWorkerPool): SileroWorkerPool {
  pools.push(pool);
  return pool;
}
afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.close()));
}, REAL_WORKER_TEST_MS);

describe("SileroWorkerPool: the same probabilities as the main thread for each fixture WAV", () => {
  let pool: SileroWorkerPool;

  beforeAll(async () => {
    pool = track(new SileroWorkerPool({ size: 2 }));
    await pool.ready();
  }, REAL_WORKER_TEST_MS);

  afterAll(async () => {
    await pool.close();
  }, REAL_WORKER_TEST_MS);

  for (const relativePath of WAV_FILES) {
    it(
      `gives the same probabilities as the main thread for ${relativePath}`,
      async () => {
        const windows = windowsOf(relativePath);
        expect(windows.length).toBeGreaterThan(0);
        const expected = await mainThreadProbabilities(windows);
        const session = await pool.open();
        try {
          const actual = await poolProbabilities(session, windows);
          expect(actual).toHaveLength(expected.length);
          expect(actual).toEqual(expected);
        } finally {
          await session.close();
        }
      },
      REAL_WORKER_TEST_MS,
    );
  }
});

describe("SileroWorkerPool: sessions, workers and close", () => {
  it(
    "keeps the states of 3 sessions on one worker apart",
    async () => {
      const files = ["speech-normal.wav", "mid-pause.wav", "noise-only.wav"];
      const windowLists = files.map((file) => windowsOf(file));
      const expected: number[][] = [];
      for (const windows of windowLists) expected.push(await mainThreadProbabilities(windows));

      const pool = track(new SileroWorkerPool({ size: 1 }));
      try {
        const sessions = [await pool.open(), await pool.open(), await pool.open()];
        const pending: Promise<number>[][] = [[], [], []];
        const longest = Math.max(...windowLists.map((windows) => windows.length));
        // The windows of the 3 sessions go to the worker in turn, with no wait.
        for (let i = 0; i < longest; i += 1) {
          for (let s = 0; s < 3; s += 1) {
            const window = windowLists[s]?.[i];
            if (window !== undefined) pending[s]?.push(sessions[s]!.probability(window));
          }
        }
        const stats = await pool.stats();
        expect(stats.map((entry) => entry.openSessions)).toEqual([3]);
        const actual = await Promise.all(pending.map((list) => Promise.all(list)));
        for (let s = 0; s < 3; s += 1) {
          expect(actual[s], files[s]).toEqual(expected[s]);
        }
        for (const session of sessions) await session.close();
      } finally {
        await pool.close();
      }
    },
    REAL_WORKER_TEST_MS,
  );

  it(
    "gives the same segment events as the main-thread adapter for speech-normal.wav",
    async () => {
      const pcm = pcmOf("speech-normal.wav");
      const frames = Math.floor(pcm.byteLength / MIC_FRAME_BYTES);
      const pool = track(new SileroWorkerPool({ size: 1 }));
      try {
        const adapter = new SileroPoolVadSegmenterAdapter(pool);
        expect(adapter.name).toBe("silero-vad");
        const pooled = await adapter.open();
        const main = await new SileroVadSegmenterAdapter().open();
        const pooledEvents: VadSegmentEvent[] = [];
        const mainEvents: VadSegmentEvent[] = [];
        for (let seq = 0; seq < frames; seq += 1) {
          const frame = pcm.subarray(seq * MIC_FRAME_BYTES, (seq + 1) * MIC_FRAME_BYTES);
          pooledEvents.push(...(await pooled.feedFrame(frame, seq)));
          mainEvents.push(...(await main.feedFrame(frame, seq)));
        }
        await pooled.close();
        await main.close();
        expect(mainEvents.length).toBeGreaterThan(0);
        expect(pooledEvents).toEqual(mainEvents);
      } finally {
        await pool.close();
      }
    },
    REAL_WORKER_TEST_MS,
  );

  it(
    "releases the state of a session in the worker on close()",
    async () => {
      const windows = windowsOf("speech-normal.wav");
      const pool = track(new SileroWorkerPool({ size: 1 }));
      try {
        const sessions = [await pool.open(), await pool.open(), await pool.open()];
        for (const [i, session] of sessions.entries()) {
          expect(typeof (await session.probability(windows[i + 10]!))).toBe("number");
        }
        expect(await pool.stats()).toEqual([{ index: 0, alive: true, openSessions: 3, workerSessions: 3 }]);

        await sessions[0]!.close();
        expect(await pool.stats()).toEqual([{ index: 0, alive: true, openSessions: 2, workerSessions: 2 }]);

        // reset() gives the start state again (rule P5): the next window gives the value of a new session.
        const [first] = await mainThreadProbabilities([windows[0]!]);
        sessions[1]!.reset();
        expect(await sessions[1]!.probability(windows[0]!)).toBe(first);

        await sessions[1]!.close();
        await sessions[2]!.close();
        expect(await pool.stats()).toEqual([{ index: 0, alive: true, openSessions: 0, workerSessions: 0 }]);
      } finally {
        await pool.close();
      }
    },
    REAL_WORKER_TEST_MS,
  );

  it("gives a new session to the worker with the fewest open sessions", async () => {
    const created: Array<{ readonly file: string; readonly data: SileroWorkerData; readonly worker: FakeWorker }> = [];
    const pool = track(
      new SileroWorkerPool({
        size: 3,
        createWorker: (file, data) => {
          const worker = new FakeWorker();
          created.push({ file, data, worker });
          return worker;
        },
      }),
    );
    try {
      // The constructor and stats() start no worker (rules P1 and P8).
      expect(await pool.stats()).toEqual([0, 1, 2].map((index) => ({ index, alive: false, openSessions: 0, workerSessions: null })));
      expect(created).toHaveLength(0);

      const counts = async (): Promise<number[]> => (await pool.stats()).map((entry) => entry.openSessions);
      const s1 = await pool.open();
      expect(created).toHaveLength(3);
      expect(await counts()).toEqual([1, 0, 0]);
      const s2 = await pool.open();
      expect(await counts()).toEqual([1, 1, 0]);
      const s3 = await pool.open();
      expect(await counts()).toEqual([1, 1, 1]);
      const s4 = await pool.open();
      expect(await counts()).toEqual([2, 1, 1]);
      await s2.close();
      expect(await counts()).toEqual([2, 0, 1]);
      const s5 = await pool.open();
      expect(await counts()).toEqual([2, 1, 1]);
      // Two slots with the fewest open sessions: the lowest index.
      const s6 = await pool.open();
      expect(await counts()).toEqual([2, 2, 1]);

      // The infer message of a session goes to the worker of its slot.
      expect(await s1.probability(new Float32Array(512))).toBe(0.25);
      expect(await s3.probability(new Float32Array(512))).toBe(0.25);
      expect(await s5.probability(new Float32Array(512))).toBe(0.25);
      expect(created.map((entry) => entry.worker.posts("infer"))).toEqual([1, 1, 1]);

      for (const entry of created) {
        expect(path.resolve(entry.file)).toBe(path.resolve(SILERO_WORKER_FILE));
        expect(entry.data).toEqual({ kind: "silero-vad-worker", modelPath: DEFAULT_SILERO_MODEL_PATH });
      }
      expect(path.resolve(SILERO_WORKER_FILE)).toBe(path.resolve(__dirname, "silero-worker.ts"));

      for (const session of [s1, s3, s4, s5, s6]) await session.close();
      await pool.close();
      for (const entry of created) {
        expect(entry.worker.posts("shutdown")).toBe(1);
        expect(entry.worker.terminate).not.toHaveBeenCalled();
      }
    } finally {
      await pool.close();
    }
  });

  it(
    "rejects the pending requests and the later requests of a session when its worker stops",
    async () => {
      const { handles, createWorker } = realWorkers();
      const pool = track(new SileroWorkerPool({ size: 1, createWorker }));
      try {
        const session = await pool.open();
        const segmenters: VadSegmenter[] = [
          await new SileroPoolVadSegmenterAdapter(pool).open(),
          await new SileroPoolVadSegmenterAdapter(pool).open(),
        ];
        expect(handles).toHaveLength(1);
        const worker = handles[0]!;
        const exited = exitOf(worker);

        const windows = windowsOf("speech-normal.wav");
        const pcm = pcmOf("speech-normal.wav");
        const requests = Array.from({ length: 200 }, (_, i) => session.probability(windows[i % windows.length]!));
        const frameRequests = segmenters.flatMap((segmenter, s) =>
          Array.from({ length: 50 }, (_, i) => Promise.resolve(segmenter.feedFrame(frameAt(pcm, s * 100 + i), s * 100 + i))),
        );
        // A message with a different type makes the worker throw, and the thread stops (rule W8).
        worker.postMessage({ type: "bogus" });

        const settled = await Promise.allSettled(requests);
        const frameSettled = await Promise.allSettled(frameRequests);
        await exited;

        expect(settled).toHaveLength(200);
        const rejected = rejectionsOf(settled);
        expect(rejected.length).toBeGreaterThanOrEqual(1);
        for (const reason of rejected) expectWorkerStopped(reason);
        for (const result of settled) {
          if (result.status === "fulfilled") expect(typeof result.value).toBe("number");
        }
        for (const reason of rejectionsOf(frameSettled)) {
          expect(reason).toBeInstanceOf(AdapterError);
          expect(reason).toMatchObject({ stage: "vad" });
        }

        // A later request rejects in the same way.
        const later = await session.probability(windows[0]!).catch((err: unknown) => err);
        expectWorkerStopped(later);

        // The next feedFrame calls of each open segmenter session reject with an AdapterError of the stage vad.
        // Two frames (640 samples) always complete one window of 512 samples.
        for (const [s, segmenter] of segmenters.entries()) {
          const next = await Promise.allSettled([
            Promise.resolve(segmenter.feedFrame(frameAt(pcm, 500 + s), 500 + s)),
            Promise.resolve(segmenter.feedFrame(frameAt(pcm, 501 + s), 501 + s)),
          ]);
          const nextRejected = rejectionsOf(next);
          expect(nextRejected.length, `segmenter ${s}`).toBeGreaterThanOrEqual(1);
          for (const reason of nextRejected) {
            expect(reason).toBeInstanceOf(AdapterError);
            expect(reason).toMatchObject({ stage: "vad" });
          }
        }

        await expect(session.close()).resolves.toBeUndefined();
        for (const segmenter of segmenters) await expect(segmenter.close()).resolves.toBeUndefined();
        const stats = await pool.stats();
        expect(stats).toHaveLength(1);
        expect(stats[0]).toMatchObject({ index: 0, alive: false, openSessions: 0, workerSessions: null });
        expect(handles).toHaveLength(1);
      } finally {
        await pool.close();
      }
    },
    REAL_WORKER_TEST_MS,
  );

  it(
    "keeps the sessions of the other worker, and starts a new worker at the next open()",
    async () => {
      const windows = windowsOf("mid-pause.wav");
      const expected = await mainThreadProbabilities(windows);
      const { handles, createWorker } = realWorkers();
      const pool = track(new SileroWorkerPool({ size: 2, createWorker }));
      try {
        const onSlot0 = await pool.open();
        const onSlot1 = await pool.open();
        expect(handles).toHaveLength(2);
        // ready() starts the workers in the sequence of the slots (rule P2): handles[0] is the worker of slot 0.
        const exited = exitOf(handles[0]!);
        handles[0]!.postMessage({ type: "bogus" });
        await exited;

        expectWorkerStopped(await onSlot0.probability(windows[0]!).catch((err: unknown) => err));
        expect(await poolProbabilities(onSlot1, windows)).toEqual(expected);

        const stats = await pool.stats();
        expect(stats[0]).toMatchObject({ index: 0, alive: false, openSessions: 0, workerSessions: null });
        expect(stats[1]).toEqual({ index: 1, alive: true, openSessions: 1, workerSessions: 1 });

        const onNewWorker = await pool.open();
        expect(handles).toHaveLength(3);
        expect(await poolProbabilities(onNewWorker, windows)).toEqual(expected);
        expect((await pool.stats()).map((entry) => entry.alive)).toEqual([true, true]);

        for (const session of [onSlot0, onSlot1, onNewWorker]) await session.close();
      } finally {
        await pool.close();
      }
    },
    REAL_WORKER_TEST_MS,
  );

  it(
    "stops each worker on close(), and rejects open() after that",
    async () => {
      const { handles, createWorker } = realWorkers();
      const pool = track(new SileroWorkerPool({ size: 2, createWorker }));
      await pool.ready();
      expect(handles).toHaveLength(2);
      const exitCodes: number[] = [];
      for (const worker of handles) worker.once("exit", (code: number) => exitCodes.push(code));
      const windows = windowsOf("speech-normal.wav");
      const session = await pool.open();
      expect(typeof (await session.probability(windows[0]!))).toBe("number");

      await pool.close();
      // close() resolves after the exit event of each worker (rule P9). The shutdown message ends each thread.
      expect(exitCodes).toEqual([0, 0]);

      const openError = await pool.open().catch((err: unknown) => err);
      expect(openError).toBeInstanceOf(AdapterError);
      expect(openError).toMatchObject({ stage: "vad", code: "vad_open_failed" });
      await expect(pool.ready()).rejects.toMatchObject({ stage: "vad", code: "vad_open_failed" });
      expectWorkerStopped(await session.probability(windows[1]!).catch((err: unknown) => err));
      await expect(session.close()).resolves.toBeUndefined();
      await expect(pool.close()).resolves.toBeUndefined();
      expect(handles).toHaveLength(2);
      expect((await pool.stats()).map((entry) => entry.alive)).toEqual([false, false]);
    },
    REAL_WORKER_TEST_MS,
  );

  it(
    "settles each request in flight on close() and does not call terminate()",
    async () => {
      // terminateCalls[i] counts the terminate() calls of worker i. The wrapper calls the real terminate().
      const terminateCalls: number[] = [];
      const pool = track(
        new SileroWorkerPool({
          size: 1,
          createWorker: (file, data) => {
            const worker = new Worker(file, { workerData: data });
            const index = terminateCalls.length;
            terminateCalls.push(0);
            const terminate = worker.terminate.bind(worker);
            worker.terminate = () => {
              terminateCalls[index] = (terminateCalls[index] ?? 0) + 1;
              return terminate();
            };
            return worker;
          },
        }),
      );
      const windows = windowsOf("speech-normal.wav");
      const session = await pool.open();
      const requests = Array.from({ length: 200 }, (_, i) => session.probability(windows[i % windows.length]!));
      await pool.close();
      const settled = await Promise.allSettled(requests);
      expect(settled).toHaveLength(200);
      for (const result of settled) {
        if (result.status === "fulfilled") {
          expect(typeof result.value).toBe("number");
        } else {
          expect(result.reason).toBeInstanceOf(AdapterError);
          expect(result.reason).toMatchObject({ stage: "vad" });
        }
      }
      expect(terminateCalls).toEqual([0]);
    },
    REAL_WORKER_TEST_MS,
  );

  it("calls terminate() only after the time limit when a worker does not exit", async () => {
    const fakes: FakeWorker[] = [];
    const pool = track(
      new SileroWorkerPool({
        size: 1,
        closeTimeoutMs: 50,
        createWorker: () => {
          const worker = new FakeWorker({ exitOnShutdown: false });
          fakes.push(worker);
          return worker;
        },
      }),
    );
    await pool.ready();
    expect(fakes).toHaveLength(1);
    const started = performance.now();
    await expect(pool.close()).resolves.toBeUndefined();
    const elapsed = performance.now() - started;
    expect(fakes[0]!.posts("shutdown")).toBe(1);
    expect(fakes[0]!.terminate).toHaveBeenCalledTimes(1);
    expect(elapsed).toBeGreaterThanOrEqual(40);
    await expect(pool.close()).resolves.toBeUndefined();
    expect(fakes[0]!.terminate).toHaveBeenCalledTimes(1);
  });

  it(
    "rejects ready() with vad_open_failed when the model file does not exist",
    async () => {
      const { handles, createWorker } = realWorkers();
      const pool = track(
        new SileroWorkerPool({ size: 1, modelPath: path.join(__dirname, "no-such-model.onnx"), createWorker }),
      );
      try {
        const readyError = await pool.ready().catch((err: unknown) => err);
        expect(readyError).toBeInstanceOf(AdapterError);
        expect(readyError).toMatchObject({ stage: "vad", code: "vad_open_failed", retryable: false });
        expect(handles).toHaveLength(1);

        // A later open() starts the absent worker again (rules P2 and P3), and it fails in the same way.
        const openError = await pool.open().catch((err: unknown) => err);
        expect(openError).toBeInstanceOf(AdapterError);
        expect(openError).toMatchObject({ stage: "vad", code: "vad_open_failed", retryable: false });
        expect(handles).toHaveLength(2);
      } finally {
        await pool.close();
      }
    },
    REAL_WORKER_TEST_MS,
  );

  it("rejects a window that does not have 512 samples, and gives 0 after close() of the session", async () => {
    const fakes: FakeWorker[] = [];
    const pool = track(
      new SileroWorkerPool({
        size: 1,
        createWorker: () => {
          const worker = new FakeWorker();
          fakes.push(worker);
          return worker;
        },
      }),
    );
    try {
      const session = await pool.open();
      const fake = fakes[0]!;
      for (const length of [0, 511, 513]) {
        const err = await session.probability(new Float32Array(length)).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(AdapterError);
        expect(err).toMatchObject({ stage: "vad", code: "vad_invalid_window", retryable: false });
      }
      expect(fake.posts("infer")).toBe(0);
      expect(await session.probability(new Float32Array(512))).toBe(0.25);
      expect(fake.posts("infer")).toBe(1);

      session.reset();
      expect(fake.posts("reset")).toBe(1);

      await session.close();
      expect(fake.posts("close")).toBe(1);
      expect(await session.probability(new Float32Array(512))).toBe(0);
      expect(fake.posts("infer")).toBe(1);
      expect(() => session.reset()).not.toThrow();
      expect(fake.posts("reset")).toBe(1);
      await expect(session.close()).resolves.toBeUndefined();
    } finally {
      await pool.close();
    }
  });

  it("throws a RangeError for a size that is not an integer from 1 to 16", async () => {
    expect(MAX_SILERO_WORKERS).toBe(16);
    expect(DEFAULT_POOL_CLOSE_TIMEOUT_MS).toBe(2000);
    const createWorker = vi.fn(() => new FakeWorker());
    for (const size of [0, 17, 1.5, -1, Number.NaN]) {
      expect(() => new SileroWorkerPool({ size, createWorker }), `size ${size}`).toThrow(RangeError);
    }
    for (const size of [1, 16]) {
      const pool = track(new SileroWorkerPool({ size, createWorker }));
      expect(pool.size).toBe(size);
      expect(pool.name).toBe("silero-vad");
      await pool.close();
    }
    expect(createWorker).not.toHaveBeenCalled();
  });
});
