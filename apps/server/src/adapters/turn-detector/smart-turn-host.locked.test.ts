// Locked test of subtask S3 (run 20261228-1511-smartturn). The verifier wrote it before the code.
// The host of the Smart Turn worker thread: the 1-time check of the model file, the start of 1 worker,
// the queue with 1 run at a time and 1 queued request for each owner, abort, worker exit and close.
// Most tests use a manual fake worker handle: the test sends each reply of the worker itself.
// The last test starts a real worker thread with a garbage model file. No test needs the real model.
// Run 20261228-2125-stfix, item f3: a queued request now stays for a new worker after an exit (1 test changed).
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AdapterError } from "../types.js";
import {
  DEFAULT_SMART_TURN_CLOSE_TIMEOUT_MS,
  SMART_TURN_WORKER_FILE,
  type SmartTurnScoreResult,
  type SmartTurnWorkerHandle,
  SmartTurnWorkerHost,
  verifySmartTurnModelFile,
} from "./smart-turn-host.js";
import type { SmartTurnWorkerData } from "./smart-turn-worker.js";

type Listener = (value: unknown) => void;

interface PostedMessage {
  readonly type: string;
  readonly requestId?: number;
  readonly samples?: Int16Array;
}

/** A fake worker handle. The test sends the replies of the worker with ready(), reply() and the emit functions. */
class ManualWorker {
  readonly posted: PostedMessage[] = [];
  readonly transfers: unknown[][] = [];
  readonly refCalls: ("ref" | "unref")[] = [];
  terminateCalls = 0;
  exited = false;
  exitOnShutdown = true;
  readonly #listeners = new Map<string, Listener[]>();

  constructor(readonly data: SmartTurnWorkerData) {}

  postMessage(message: unknown, transfer?: readonly unknown[]): void {
    this.posted.push(message as PostedMessage);
    this.transfers.push(transfer === undefined ? [] : [...transfer]);
    if ((message as PostedMessage).type === "shutdown" && this.exitOnShutdown) {
      setImmediate(() => this.emitExit(0));
    }
  }

  on(event: string, listener: Listener): this {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
    return this;
  }

  terminate(): Promise<number> {
    this.terminateCalls += 1;
    this.emitExit(1);
    return Promise.resolve(1);
  }

  ref(): void {
    this.refCalls.push("ref");
  }

  unref(): void {
    this.refCalls.push("unref");
  }

  /** A Node.js Worker is ref'd when it starts. */
  get refd(): boolean {
    return this.refCalls.at(-1) !== "unref";
  }

  emit(event: string, value: unknown): void {
    for (const listener of this.#listeners.get(event) ?? []) listener(value);
  }

  ready(): void {
    this.emit("message", { type: "ready" });
  }

  scores(): { readonly requestId: number; readonly samples: Int16Array }[] {
    return this.posted
      .filter((m) => m.type === "score")
      .map((m) => ({ requestId: m.requestId as number, samples: m.samples as Int16Array }));
  }

  reply(index: number, probability: number): void {
    const request = this.scores()[index];
    if (request === undefined) throw new Error(`no score request ${index}`);
    this.emit("message", { type: "result", requestId: request.requestId, probability, preparationMs: 11, inferenceMs: 22 });
  }

  emitExit(code: number): void {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", code);
  }
}

/** The state of a promise, without await. */
function track<T>(promise: Promise<T>): { settled: boolean; ok: boolean; value?: T; error?: unknown } {
  const state: { settled: boolean; ok: boolean; value?: T; error?: unknown } = { settled: false, ok: false };
  promise.then(
    (value) => {
      state.settled = true;
      state.ok = true;
      state.value = value;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

/** Lets 20 microtasks run, but no timer and no I/O callback: the result is there "at once". */
async function microtasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** Lets the pending microtasks, I/O callbacks and timers of 0 ms run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

let dir: string;
let modelPath: string;
let expected: { readonly bytes: number; readonly sha256: string };

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-host-"));
  const bytes = new TextEncoder().encode("a small fake model file for the host test");
  modelPath = path.join(dir, "fake-model.onnx");
  await writeFile(modelPath, bytes);
  expected = { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeHost(options: { readonly modelPath?: string; readonly closeTimeoutMs?: number } = {}): {
  readonly host: SmartTurnWorkerHost;
  readonly workers: ManualWorker[];
  readonly env: Record<string, string | undefined>;
  readonly telemetryAtStart: (string | undefined)[];
} {
  const workers: ManualWorker[] = [];
  const env: Record<string, string | undefined> = {};
  const telemetryAtStart: (string | undefined)[] = [];
  const host = new SmartTurnWorkerHost({
    modelPath: options.modelPath ?? modelPath,
    expected,
    env,
    closeTimeoutMs: options.closeTimeoutMs ?? 50,
    createWorker: (data: SmartTurnWorkerData) => {
      telemetryAtStart.push(env.ORT_DISABLE_TELEMETRY);
      const worker = new ManualWorker(data);
      workers.push(worker);
      return worker as unknown as SmartTurnWorkerHandle;
    },
  });
  return { host, workers, env, telemetryAtStart };
}

/** ready() of the host, with the ready reply of worker number `count`. */
async function startWorker(host: SmartTurnWorkerHost, workers: ManualWorker[], count = 1): Promise<ManualWorker> {
  const ready = host.ready();
  await vi.waitFor(() => expect(workers).toHaveLength(count));
  const worker = workers[count - 1]!;
  worker.ready();
  await ready;
  return worker;
}

const signal = (): AbortSignal => new AbortController().signal;
const samples = (first: number, length = 8): Int16Array => Int16Array.from({ length }, (_, i) => first + i);

function expectDetectorError(error: unknown, code: "turn_detector_error" | "aborted"): void {
  expect(error).toBeInstanceOf(AdapterError);
  expect(error).toMatchObject({ stage: "vad", code });
}

describe("verifySmartTurnModelFile", () => {
  it("rejects an absent file with the path and the download command", async () => {
    const absent = path.join(dir, "absent", "smart-turn-v3.2-cpu.onnx");
    const error = await verifySmartTurnModelFile(absent, expected).then(() => null, (e: unknown) => e);
    expectDetectorError(error, "turn_detector_error");
    expect((error as Error).message).toBe(
      `The Smart Turn model file is absent: ${absent}. Download it with "pnpm -C apps/server model:smart-turn" from the repo root.`,
    );
  });

  it("rejects a wrong size with the pinned size by default", async () => {
    const file = path.join(dir, "ten-bytes.onnx");
    await writeFile(file, new Uint8Array(10));
    const error = await verifySmartTurnModelFile(file).then(() => null, (e: unknown) => e);
    expectDetectorError(error, "turn_detector_error");
    expect((error as Error).message).toBe(`The Smart Turn model file ${file} has 10 bytes, not 8679182 bytes.`);
  });

  it("rejects a wrong SHA-256 with the actual and the expected value", async () => {
    const file = path.join(dir, "zeros.onnx");
    const zeros = new Uint8Array(10);
    await writeFile(file, zeros);
    const actual = createHash("sha256").update(zeros).digest("hex");
    const want = "0".repeat(64);
    const error = await verifySmartTurnModelFile(file, { bytes: 10, sha256: want }).then(() => null, (e: unknown) => e);
    expectDetectorError(error, "turn_detector_error");
    expect((error as Error).message).toBe(`The Smart Turn model file ${file} has the SHA-256 ${actual}, not ${want}.`);
  });

  it("resolves for a file with the expected size and SHA-256", async () => {
    await expect(verifySmartTurnModelFile(modelPath, expected)).resolves.toBeUndefined();
  });
});

describe("SmartTurnWorkerHost start", () => {
  it("has the worker file and the default close time limit", () => {
    expect(SMART_TURN_WORKER_FILE).toBeInstanceOf(URL);
    expect(SMART_TURN_WORKER_FILE.pathname.endsWith("/smart-turn-worker.ts")).toBe(true);
    expect(existsSync(fileURLToPath(SMART_TURN_WORKER_FILE))).toBe(true);
    expect(DEFAULT_SMART_TURN_CLOSE_TIMEOUT_MS).toBe(2000);
  });

  it("the constructor starts no worker and examines no file", () => {
    const { host, workers } = makeHost({ modelPath: path.join(dir, "absent.onnx") });
    expect(host.modelPath).toBe(path.join(dir, "absent.onnx"));
    expect(workers).toHaveLength(0);
    expect(host.stats).toEqual({ verifications: 0, workerStarts: 0, workerAlive: false, queued: 0, running: false });
    expect(host.modelFileExists()).toBe(false);
    expect(makeHost().host.modelFileExists()).toBe(true);
  });

  it("an absent model file rejects ready() with turn_detector_error, 1 check only, and starts no worker", async () => {
    const absent = path.join(dir, "absent-ready.onnx");
    const { host, workers } = makeHost({ modelPath: absent });
    for (let i = 0; i < 2; i += 1) {
      const error = await host.ready().then(() => null, (e: unknown) => e);
      expectDetectorError(error, "turn_detector_error");
      expect((error as Error).message).toContain(absent);
      expect((error as Error).message).toContain("pnpm -C apps/server model:smart-turn");
    }
    expect(workers).toHaveLength(0);
    expect(host.stats.verifications).toBe(1);
    expect(host.stats.workerStarts).toBe(0);
  });

  it("the first ready() starts 1 worker with the model path, after the telemetry of ONNX Runtime is off", async () => {
    const { host, workers, env, telemetryAtStart } = makeHost();
    const a = host.ready();
    const b = host.ready();
    await vi.waitFor(() => expect(workers).toHaveLength(1));
    expect(workers[0]!.data).toEqual({ kind: "smart-turn-worker", modelPath });
    expect(telemetryAtStart).toEqual(["1"]);
    expect(env.ORT_DISABLE_TELEMETRY).toBe("1");
    // The worker is ref'd while it loads the model.
    expect(workers[0]!.refd).toBe(true);
    workers[0]!.ready();
    await Promise.all([a, b, host.ready()]);
    expect(workers).toHaveLength(1);
    expect(host.stats).toEqual({ verifications: 1, workerStarts: 1, workerAlive: true, queued: 0, running: false });
    await flush();
    // Idle: the worker does not keep the process alive.
    expect(workers[0]!.refd).toBe(false);
  });

  it("a load_error reply rejects ready() or the next score() with turn_detector_error", async () => {
    const { host, workers } = makeHost();
    const ready = track(host.ready());
    await vi.waitFor(() => expect(workers).toHaveLength(1));
    workers[0]!.emit("message", { type: "load_error", message: "other tensor names" });
    await flush();
    let error: unknown = ready.error;
    if (ready.ok) {
      error = await host.score({}, samples(0), signal()).then(() => null, (e: unknown) => e);
    }
    await vi.waitFor(() => expect(ready.settled || error !== undefined).toBe(true));
    expectDetectorError(error, "turn_detector_error");
  });
});

describe("SmartTurnWorkerHost queue", () => {
  it("posts a copy of the samples, transfers its buffer, and resolves with the reply of the worker", async () => {
    const { host, workers } = makeHost();
    const worker = await startWorker(host, workers);
    const input = samples(100);
    const result = track(host.score({}, input, signal()));
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(1));
    const posted = worker.scores()[0]!;
    expect(typeof posted.requestId).toBe("number");
    expect(posted.samples).not.toBe(input);
    expect([...posted.samples]).toEqual([...samples(100)]);
    input.fill(0);
    expect([...posted.samples]).toEqual([...samples(100)]);
    const transfer = worker.transfers[worker.posted.findIndex((m) => m.type === "score")]!;
    expect(transfer).toContain(posted.samples.buffer);
    expect(host.stats.running).toBe(true);
    expect(worker.refd).toBe(true);
    worker.reply(0, 0.6875);
    await vi.waitFor(() => expect(result.settled).toBe(true));
    expect(result.value).toEqual({ probability: 0.6875, preparationMs: 11, inferenceMs: 22 } satisfies SmartTurnScoreResult);
    await flush();
    expect(host.stats.running).toBe(false);
    expect(worker.refd).toBe(false);
  });

  it("runs 1 request at a time, in the sequence of the calls, for the owners that share the worker", async () => {
    const { host, workers } = makeHost();
    const worker = await startWorker(host, workers);
    const a = track(host.score({ id: "a" }, samples(1), signal()));
    const b = track(host.score({ id: "b" }, samples(2), signal()));
    const c = track(host.score({ id: "c" }, samples(3), signal()));
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(1));
    await flush();
    expect(worker.scores()).toHaveLength(1);
    expect(worker.scores()[0]!.samples[0]).toBe(1);
    expect(host.stats.queued).toBe(2);
    expect(host.stats.running).toBe(true);
    worker.reply(0, 0.1);
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(2));
    expect(worker.scores()[1]!.samples[0]).toBe(2);
    worker.reply(1, 0.2);
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(3));
    expect(worker.scores()[2]!.samples[0]).toBe(3);
    worker.reply(2, 0.3);
    await vi.waitFor(() => expect(c.settled).toBe(true));
    expect([a.value?.probability, b.value?.probability, c.value?.probability]).toEqual([0.1, 0.2, 0.3]);
    expect(workers).toHaveLength(1);
  });

  it("a newer request of the same owner replaces its queued request, which rejects with the code aborted", async () => {
    const { host, workers } = makeHost();
    const worker = await startWorker(host, workers);
    const owner = {};
    const running = track(host.score({}, samples(1), signal()));
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(1));
    const older = track(host.score(owner, samples(20), signal()));
    const newer = track(host.score(owner, samples(30), signal()));
    await vi.waitFor(() => expect(older.settled).toBe(true));
    expectDetectorError(older.error, "aborted");
    expect(host.stats.queued).toBe(1);
    worker.reply(0, 0.5);
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(2));
    expect(worker.scores()[1]!.samples[0]).toBe(30);
    worker.reply(1, 0.75);
    await vi.waitFor(() => expect(newer.settled).toBe(true));
    expect(newer.value?.probability).toBe(0.75);
    expect(running.value?.probability).toBe(0.5);
    await flush();
    expect(worker.scores()).toHaveLength(2);
  });

  it("an abort of a queued request removes it at once, so it does not run", async () => {
    const { host, workers } = makeHost();
    const worker = await startWorker(host, workers);
    track(host.score({}, samples(1), signal()));
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(1));
    const controller = new AbortController();
    const queued = track(host.score({}, samples(2), controller.signal));
    await flush();
    expect(host.stats.queued).toBe(1);
    controller.abort();
    await microtasks();
    expect(queued.settled).toBe(true);
    expectDetectorError(queued.error, "aborted");
    expect(host.stats.queued).toBe(0);
    worker.reply(0, 0.5);
    await flush();
    expect(worker.scores()).toHaveLength(1);
  });

  it("an abort of the running request rejects at once; the next request waits for the end of that run", async () => {
    const { host, workers } = makeHost();
    const worker = await startWorker(host, workers);
    const controller = new AbortController();
    const running = track(host.score({}, samples(1), controller.signal));
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(1));
    controller.abort();
    await microtasks();
    expect(running.settled).toBe(true);
    expectDetectorError(running.error, "aborted");
    const next = track(host.score({}, samples(2), signal()));
    await flush();
    // The worker still runs the aborted request: 1 run at a time.
    expect(worker.scores()).toHaveLength(1);
    worker.reply(0, 0.9);
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(2));
    expect(running.error).toBeDefined();
    worker.reply(1, 0.4);
    await vi.waitFor(() => expect(next.settled).toBe(true));
    expect(next.value?.probability).toBe(0.4);
  });

  it("a signal that aborted before the call rejects at once, and nothing is posted", async () => {
    const { host, workers } = makeHost();
    const worker = await startWorker(host, workers);
    const controller = new AbortController();
    controller.abort();
    const result = track(host.score({}, samples(1), controller.signal));
    await microtasks();
    expect(result.settled).toBe(true);
    expectDetectorError(result.error, "aborted");
    await flush();
    expect(worker.scores()).toHaveLength(0);
  });

  it("an error reply rejects with turn_detector_error, and the next request runs", async () => {
    const { host, workers } = makeHost();
    const worker = await startWorker(host, workers);
    const failed = track(host.score({}, samples(1), signal()));
    const next = track(host.score({}, samples(2), signal()));
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(1));
    worker.emit("message", { type: "error", requestId: worker.scores()[0]!.requestId, message: "inference failed" });
    await vi.waitFor(() => expect(failed.settled).toBe(true));
    expectDetectorError(failed.error, "turn_detector_error");
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(2));
    worker.reply(1, 0.3);
    await vi.waitFor(() => expect(next.settled).toBe(true));
    expect(next.value?.probability).toBe(0.3);
  });
});

describe("SmartTurnWorkerHost worker exit", () => {
  it("an exit rejects the running request; the queued request stays and runs in a new worker with no new check", async () => {
    const { host, workers } = makeHost();
    const first = await startWorker(host, workers);
    const running = track(host.score({ id: 1 }, samples(1), signal()));
    const queued = track(host.score({ id: 2 }, samples(2), signal()));
    await vi.waitFor(() => expect(first.scores()).toHaveLength(1));
    first.emitExit(1);
    await vi.waitFor(() => expect(running.settled).toBe(true));
    expectDetectorError(running.error, "turn_detector_error");
    await flush();
    expect(queued.settled).toBe(false);
    expect(host.stats).toMatchObject({ workerAlive: true, queued: 1, running: false });

    const second = await startWorker(host, workers, 2);
    expect(second).not.toBe(first);
    expect(host.stats).toMatchObject({ verifications: 1, workerStarts: 2, workerAlive: true });
    await vi.waitFor(() => expect(second.scores()).toHaveLength(1));
    expect(second.scores()[0]!.samples[0]).toBe(2);
    second.reply(0, 0.45);
    await vi.waitFor(() => expect(queued.settled).toBe(true));
    expect(queued.value?.probability).toBe(0.45);
    const after = track(host.score({}, samples(5), signal()));
    await vi.waitFor(() => expect(second.scores()).toHaveLength(2));
    second.reply(1, 0.55);
    await vi.waitFor(() => expect(after.settled).toBe(true));
    expect(after.value?.probability).toBe(0.55);
  });

  it("an error event and an exit during a run reject the run with turn_detector_error", async () => {
    const { host, workers } = makeHost();
    const worker = await startWorker(host, workers);
    const running = track(host.score({}, samples(1), signal()));
    await vi.waitFor(() => expect(worker.scores()).toHaveLength(1));
    worker.emit("error", new Error("worker crashed"));
    worker.emitExit(1);
    await vi.waitFor(() => expect(running.settled).toBe(true));
    expectDetectorError(running.error, "turn_detector_error");
  });

  it("an exit while the model loads rejects ready() or the next score() with turn_detector_error", async () => {
    const { host, workers } = makeHost();
    const ready = track(host.ready());
    await vi.waitFor(() => expect(workers).toHaveLength(1));
    workers[0]!.emitExit(1);
    await flush();
    let error: unknown = ready.error;
    if (ready.ok) {
      error = await host.score({}, samples(0), signal()).then(() => null, (e: unknown) => e);
    }
    expectDetectorError(error, "turn_detector_error");
  });
});

describe("SmartTurnWorkerHost close", () => {
  it("posts shutdown, waits for the exit, and then rejects ready() and score(); a second close() does nothing", async () => {
    const { host, workers } = makeHost();
    const worker = await startWorker(host, workers);
    await host.close();
    expect(worker.posted.filter((m) => m.type === "shutdown")).toHaveLength(1);
    expect(worker.exited).toBe(true);
    expect(worker.terminateCalls).toBe(0);
    expect(host.stats.workerAlive).toBe(false);
    expectDetectorError(await host.ready().then(() => null, (e: unknown) => e), "turn_detector_error");
    expectDetectorError(await host.score({}, samples(1), signal()).then(() => null, (e: unknown) => e), "turn_detector_error");
    await host.close();
    expect(worker.posted.filter((m) => m.type === "shutdown")).toHaveLength(1);
    expect(workers).toHaveLength(1);
  });

  it("calls terminate() when the worker does not exit before the close time limit", async () => {
    const { host, workers } = makeHost({ closeTimeoutMs: 50 });
    const worker = await startWorker(host, workers);
    worker.exitOnShutdown = false;
    const started = performance.now();
    await host.close();
    expect(worker.posted.filter((m) => m.type === "shutdown")).toHaveLength(1);
    expect(worker.terminateCalls).toBe(1);
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    expect(host.stats.workerAlive).toBe(false);
  });

  it("close() with no worker resolves and starts no worker", async () => {
    const { host, workers } = makeHost();
    await host.close();
    await host.close();
    expect(workers).toHaveLength(0);
  });
});

describe("SmartTurnWorkerHost with a real worker thread", () => {
  it("a garbage model file with the expected size and SHA-256 rejects ready() with turn_detector_error, and close() does not hang", async () => {
    const garbage = new TextEncoder().encode("this is not an ONNX model");
    const file = path.join(dir, "garbage.onnx");
    await writeFile(file, garbage);
    const host = new SmartTurnWorkerHost({
      modelPath: file,
      expected: { bytes: garbage.byteLength, sha256: createHash("sha256").update(garbage).digest("hex") },
    });
    try {
      const ready = await host.ready().then(() => null, (e: unknown) => e);
      let error: unknown = ready;
      if (ready === null) {
        error = await host.score({}, samples(0, 320), signal()).then(() => null, (e: unknown) => e);
      }
      expectDetectorError(error, "turn_detector_error");
      expect(host.stats.workerStarts).toBe(1);
    } finally {
      await host.close();
    }
    expect(host.stats.workerAlive).toBe(false);
  }, 60_000);
});
