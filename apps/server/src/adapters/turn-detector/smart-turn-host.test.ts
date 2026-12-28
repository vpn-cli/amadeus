// Tests of the Smart Turn host with the fake workers of fakes/fake-smart-turn-worker.ts: the real worker
// code runs in the test process on fake ports. No test needs the real model, so all tests run in CI.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createFakeSmartTurnWorkers,
  fakeSmartTurnRunner,
  type FakeSmartTurnWorkerHandle,
} from "../fakes/fake-smart-turn-worker.js";
import { AdapterError, type TurnDetectorSession } from "../types.js";
import {
  createSmartTurnWorker,
  type SmartTurnModelExpected,
  type SmartTurnWorkerHandle,
  SmartTurnWorkerHost,
  type SmartTurnWorkerHostOptions,
  verifySmartTurnModelFile,
} from "./smart-turn-host.js";
import type { SmartTurnRunner, SmartTurnWorkerData, SmartTurnWorkerReply, SmartTurnWorkerRequest } from "./smart-turn-worker.js";
import { SmartTurnTurnDetectorAdapter, type SmartTurnTurnDetectorSession } from "./smart-turn.js";

let dir: string;
let modelPath: string;
let expected: SmartTurnModelExpected;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-host-fakes-"));
  const bytes = new TextEncoder().encode("a fake Smart Turn model file for the fake workers");
  modelPath = path.join(dir, "fake-model.onnx");
  await writeFile(modelPath, bytes);
  expected = { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function hostWith(
  workers: { readonly createWorker: (data: SmartTurnWorkerData) => SmartTurnWorkerHandle },
  options: Partial<SmartTurnWorkerHostOptions> = {},
): SmartTurnWorkerHost {
  return new SmartTurnWorkerHost({
    modelPath,
    expected,
    env: {},
    closeTimeoutMs: 50,
    createWorker: workers.createWorker,
    ...options,
  });
}

function deferred<T>(): { readonly promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A runner whose runs wait until the test releases them. It records the highest count of parallel runs. */
function heldRunner(): SmartTurnRunner & {
  readonly started: number;
  readonly maxParallel: number;
  finishNext: (probability: number) => void;
} {
  const waiting: ((value: number) => void)[] = [];
  let started = 0;
  let parallel = 0;
  let maxParallel = 0;
  return {
    inputNames: ["input_features"],
    outputNames: ["logits"],
    get started(): number {
      return started;
    },
    get maxParallel(): number {
      return maxParallel;
    },
    run(): Promise<number> {
      started += 1;
      parallel += 1;
      maxParallel = Math.max(maxParallel, parallel);
      const d = deferred<number>();
      waiting.push(d.resolve);
      return d.promise.then((value) => {
        parallel -= 1;
        return value;
      });
    },
    finishNext(probability: number): void {
      const next = waiting.shift();
      if (next === undefined) throw new Error("no run waits");
      next(probability);
    },
  };
}

function frame(value: number): Uint8Array {
  const bytes = new Uint8Array(640);
  const view = new DataView(bytes.buffer);
  for (let j = 0; j < 320; j += 1) view.setInt16(2 * j, value, true);
  return bytes;
}

async function openWithSamples(host: SmartTurnWorkerHost, value: number): Promise<SmartTurnTurnDetectorSession> {
  const session = (await new SmartTurnTurnDetectorAdapter({ host }).open()) as SmartTurnTurnDetectorSession;
  session.startTurn(1);
  session.push(frame(value));
  return session;
}

const input = { turnId: 1, transcript: "", silenceMs: 0 };

function scorePosts(handle: FakeSmartTurnWorkerHandle): Extract<SmartTurnWorkerRequest, { type: "score" }>[] {
  return handle.posted.filter((m): m is Extract<SmartTurnWorkerRequest, { type: "score" }> => m.type === "score");
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("The promise did not reject.");
    },
    (error: unknown) => error,
  );
}

function expectCode(error: unknown, code: "turn_detector_error" | "aborted"): void {
  expect(error).toBeInstanceOf(AdapterError);
  expect(error).toMatchObject({ stage: "vad", code });
}

async function microtasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A worker handle that the test drives by hand: it sends no reply by itself. */
class ManualHandle implements SmartTurnWorkerHandle {
  readonly posted: SmartTurnWorkerRequest[] = [];
  readonly refLog: ("ref" | "unref")[] = [];
  readonly #listeners = new Map<string, ((value: never) => void)[]>();
  throwAtPost: number | null = null;
  terminateCalls = 0;

  postMessage(message: SmartTurnWorkerRequest): void {
    this.posted.push(message);
    if (this.throwAtPost === this.posted.length) throw new Error("could not clone the message");
  }

  on(event: string, listener: (value: never) => void): this {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: "message", value: SmartTurnWorkerReply): void;
  emit(event: "exit", value: number): void;
  emit(event: string, value: unknown): void {
    for (const listener of this.#listeners.get(event) ?? []) (listener as (v: unknown) => void)(value);
  }

  terminate(): Promise<number> {
    this.terminateCalls += 1;
    this.emit("exit", 1);
    return Promise.resolve(1);
  }

  ref(): void {
    this.refLog.push("ref");
  }

  unref(): void {
    this.refLog.push("unref");
  }
}

describe("SmartTurnWorkerHost with fake workers: start", () => {
  it("1 worker starts at the first open, and the model loads 1 time", async () => {
    const workers = createFakeSmartTurnWorkers();
    const host = hostWith(workers);
    const adapter = new SmartTurnTurnDetectorAdapter({ host });
    expect(workers.handles).toHaveLength(0);
    const sessions: TurnDetectorSession[] = [];
    for (let i = 0; i < 3; i += 1) sessions.push(await adapter.open());
    sessions.push(await new SmartTurnTurnDetectorAdapter({ host }).open());
    expect(workers.handles).toHaveLength(1);
    expect(workers.handles[0]!.loads).toEqual([modelPath]);
    expect(host.stats).toMatchObject({ verifications: 1, workerStarts: 1, workerAlive: true });
    await host.close();
  });

  it("disableOrtTelemetry runs before createWorker", async () => {
    const workers = createFakeSmartTurnWorkers();
    const env: Record<string, string | undefined> = {};
    const seen: (string | undefined)[] = [];
    const host = hostWith(
      {
        createWorker: (data) => {
          seen.push(env.ORT_DISABLE_TELEMETRY);
          return workers.createWorker(data);
        },
      },
      { env },
    );
    expect(env.ORT_DISABLE_TELEMETRY).toBeUndefined();
    await host.ready();
    expect(seen).toEqual(["1"]);
    // A value that the environment gives stays (ort-telemetry.ts).
    const kept: Record<string, string | undefined> = { ORT_DISABLE_TELEMETRY: "0" };
    const other = hostWith(createFakeSmartTurnWorkers(), { env: kept });
    await other.ready();
    expect(kept.ORT_DISABLE_TELEMETRY).toBe("0");
    await host.close();
    await other.close();
  });

  it("the ref and unref sequence of the worker is right: ref while it loads or runs, unref when it is idle", async () => {
    const handle = new ManualHandle();
    const host = hostWith({ createWorker: () => handle });
    const ready = host.ready();
    await vi.waitFor(() => expect(host.stats.workerStarts).toBe(1));
    expect(handle.refLog).toEqual(["ref"]);
    handle.emit("message", { type: "ready" });
    await ready;
    expect(handle.refLog).toEqual(["ref", "unref"]);
    const pending = host.score({}, Int16Array.of(1, 2), new AbortController().signal);
    await vi.waitFor(() => expect(handle.posted).toHaveLength(1));
    expect(handle.refLog).toEqual(["ref", "unref", "ref"]);
    const request = handle.posted[0] as Extract<SmartTurnWorkerRequest, { type: "score" }>;
    handle.emit("message", { type: "result", requestId: request.requestId, probability: 0.5, preparationMs: 1, inferenceMs: 1 });
    expect((await pending).probability).toBe(0.5);
    expect(handle.refLog).toEqual(["ref", "unref", "ref", "unref"]);
    await host.close();
  });
});

describe("SmartTurnWorkerHost with fake workers: queue", () => {
  it("calls of 2 sessions share the worker, with a maximum of 1 run at a time", async () => {
    const runner = heldRunner();
    const workers = createFakeSmartTurnWorkers({ runner });
    const host = hostWith(workers);
    const a = await openWithSamples(host, 10);
    const b = await openWithSamples(host, 20);
    const first = a.score(input, new AbortController().signal);
    const second = b.score(input, new AbortController().signal);
    await vi.waitFor(() => expect(runner.started).toBe(1));
    await flush();
    expect(runner.started).toBe(1);
    expect(host.stats).toMatchObject({ queued: 1, running: true });
    runner.finishNext(0.25);
    expect(await first).toBe(0.25);
    await vi.waitFor(() => expect(runner.started).toBe(2));
    runner.finishNext(0.5);
    expect(await second).toBe(0.5);
    expect(runner.maxParallel).toBe(1);
    expect(workers.handles).toHaveLength(1);
    const posts = scorePosts(workers.handles[0]!);
    expect(posts.map((p) => p.samples[0])).toEqual([10, 20]);
    await host.close();
  });

  it("an abort before the run removes the request from the queue, so it does not run", async () => {
    const runner = heldRunner();
    const workers = createFakeSmartTurnWorkers({ runner });
    const host = hostWith(workers);
    const a = await openWithSamples(host, 1);
    const b = await openWithSamples(host, 2);
    const first = a.score(input, new AbortController().signal);
    await vi.waitFor(() => expect(runner.started).toBe(1));
    const controller = new AbortController();
    const queued = errorOf(b.score(input, controller.signal));
    await flush();
    expect(host.stats.queued).toBe(1);
    controller.abort();
    expectCode(await queued, "aborted");
    expect(host.stats.queued).toBe(0);
    runner.finishNext(0.5);
    expect(await first).toBe(0.5);
    await flush();
    expect(runner.started).toBe(1);
    expect(scorePosts(workers.handles[0]!)).toHaveLength(1);
    await host.close();
  });

  it("a newer request of the same session replaces the queued one, and the older request rejects with code aborted", async () => {
    const runner = heldRunner();
    const workers = createFakeSmartTurnWorkers({ runner });
    const host = hostWith(workers);
    const other = await openWithSamples(host, 1);
    const session = await openWithSamples(host, 2);
    const running = other.score(input, new AbortController().signal);
    await vi.waitFor(() => expect(runner.started).toBe(1));
    const older = errorOf(session.score(input, new AbortController().signal));
    await flush();
    session.push(frame(3));
    const newer = session.score(input, new AbortController().signal);
    expectCode(await older, "aborted");
    expect(host.stats.queued).toBe(1);
    runner.finishNext(0.1);
    expect(await running).toBe(0.1);
    await vi.waitFor(() => expect(runner.started).toBe(2));
    runner.finishNext(0.9);
    expect(await newer).toBe(0.9);
    const posts = scorePosts(workers.handles[0]!);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.samples).toHaveLength(640);
    await host.close();
  });

  it("after an abort, score rejects at once with turnDetectorAbortError and does not wait for the run", async () => {
    const runner = heldRunner();
    const workers = createFakeSmartTurnWorkers({ runner });
    const host = hostWith(workers);
    const session = await openWithSamples(host, 5);
    const controller = new AbortController();
    const state: { error?: unknown } = {};
    void session.score(input, controller.signal).catch((error: unknown) => {
      state.error = error;
    });
    await vi.waitFor(() => expect(runner.started).toBe(1));
    controller.abort("barge-in");
    await microtasks();
    expectCode(state.error, "aborted");
    expect((state.error as AdapterError).message).toBe("Turn detector score aborted");
    // The run in the worker has not ended: the host still counts it.
    expect(host.stats.running).toBe(true);
    runner.finishNext(0.7);
    await vi.waitFor(() => expect(host.stats.running).toBe(false));
    expect(session.lastResult).toBeNull();
    await host.close();
  });

  it("the samples of the worker are a copy of the samples of the session", async () => {
    const workers = createFakeSmartTurnWorkers({ runner: fakeSmartTurnRunner({ probability: 0.4 }) });
    const host = hostWith(workers);
    const samples = Int16Array.from([1, 2, 3, 4]);
    const result = await host.score({}, samples, new AbortController().signal);
    expect(result.probability).toBe(0.4);
    expect(result.preparationMs).toBeGreaterThanOrEqual(0);
    expect(result.inferenceMs).toBeGreaterThanOrEqual(0);
    const posted = scorePosts(workers.handles[0]!)[0]!;
    expect(posted.samples).not.toBe(samples);
    expect([...posted.samples]).toEqual([1, 2, 3, 4]);
    await host.close();
  });
});

describe("SmartTurnWorkerHost with fake workers: failures give turn_detector_error", () => {
  it("an absent model file rejects open with turn_detector_error", async () => {
    const workers = createFakeSmartTurnWorkers();
    const absent = path.join(dir, "absent", "smart-turn-v3.2-cpu.onnx");
    const host = hostWith(workers, { modelPath: absent });
    expect(host.modelFileExists()).toBe(false);
    const error = await errorOf(new SmartTurnTurnDetectorAdapter({ host }).open());
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toContain(absent);
    expect(workers.handles).toHaveLength(0);
  });

  it("score with no earlier ready() and an absent model file rejects with turn_detector_error", async () => {
    const workers = createFakeSmartTurnWorkers();
    const host = hostWith(workers, { modelPath: path.join(dir, "absent-score.onnx") });
    const error = await errorOf(host.score({}, Int16Array.of(1), new AbortController().signal));
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toContain("pnpm -C apps/server model:smart-turn");
    expect(host.stats).toMatchObject({ queued: 0, running: false, workerStarts: 0 });
  });

  it("a worker exit before the request is posted keeps it: a second worker starts and gives its result", async () => {
    const handles: ManualHandle[] = [];
    const host = hostWith({
      createWorker: () => {
        handles.push(new ManualHandle());
        return handles.at(-1)!;
      },
    });
    const ready = host.ready();
    await vi.waitFor(() => expect(handles).toHaveLength(1));
    const handle = handles[0]!;
    handle.emit("message", { type: "ready" });
    await ready;
    const pending = host.score({}, Int16Array.of(1), new AbortController().signal);
    handle.emit("exit", 3);
    expect(handles).toHaveLength(2);
    const second = handles[1]!;
    second.emit("message", { type: "ready" });
    expect(second.posted).toHaveLength(1);
    const request = second.posted[0] as Extract<SmartTurnWorkerRequest, { type: "score" }>;
    expect([...request.samples]).toEqual([1]);
    second.emit("message", { type: "result", requestId: request.requestId, probability: 0.35, preparationMs: 1, inferenceMs: 1 });
    expect((await pending).probability).toBe(0.35);
    expect(handle.posted).toHaveLength(0);
    expect(host.stats).toMatchObject({ workerStarts: 2, queued: 0, running: false });
    await host.close();
  });

  it("a createWorker that throws at the first start rejects each queued request with turn_detector_error", async () => {
    const host = hostWith({
      createWorker: () => {
        throw new Error("no thread");
      },
    });
    const errors = await Promise.all(
      [1, 2].map((value) => errorOf(host.score({}, Int16Array.of(value), new AbortController().signal))),
    );
    for (const error of errors) {
      expectCode(error, "turn_detector_error");
      expect((error as Error).message).toBe("The Smart Turn worker did not start: no thread");
    }
    expect(host.stats).toMatchObject({ queued: 0, running: false, workerStarts: 0, workerAlive: false });
    await host.close();
  });

  it("a wrong size of the model file rejects open with turn_detector_error", async () => {
    const workers = createFakeSmartTurnWorkers();
    const host = hostWith(workers, { expected: { bytes: expected.bytes + 1, sha256: expected.sha256 } });
    const error = await errorOf(new SmartTurnTurnDetectorAdapter({ host }).open());
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toBe(
      `The Smart Turn model file ${modelPath} has ${expected.bytes} bytes, not ${expected.bytes + 1} bytes.`,
    );
    expect(workers.handles).toHaveLength(0);
  });

  it("a wrong SHA-256 of the model file rejects open with turn_detector_error", async () => {
    const workers = createFakeSmartTurnWorkers();
    const host = hostWith(workers, { expected: { bytes: expected.bytes, sha256: "f".repeat(64) } });
    const error = await errorOf(new SmartTurnTurnDetectorAdapter({ host }).open());
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toContain(`has the SHA-256 ${expected.sha256}, not ${"f".repeat(64)}.`);
    expect(workers.handles).toHaveLength(0);
    // The host keeps the result of its 1 check.
    expectCode(await errorOf(host.ready()), "turn_detector_error");
    expect(host.stats.verifications).toBe(1);
  });

  it("other tensor names reject open with turn_detector_error, and later opens start no new worker", async () => {
    const workers = createFakeSmartTurnWorkers({ runner: fakeSmartTurnRunner({ outputNames: ["probability"] }) });
    const host = hostWith(workers);
    const error = await errorOf(new SmartTurnTurnDetectorAdapter({ host }).open());
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toContain("probability");
    await vi.waitFor(() => expect(workers.handles[0]!.exited).toBe(true));
    expect(await errorOf(host.ready())).toBe(error);
    expect(workers.handles).toHaveLength(1);
    expect(host.stats).toMatchObject({ workerStarts: 1, workerAlive: false });
  });

  it("an inference error rejects score with turn_detector_error, and the next score runs", async () => {
    const workers = createFakeSmartTurnWorkers({ runner: fakeSmartTurnRunner({ failAtRun: 1, probability: 0.6 }) });
    const host = hostWith(workers);
    const session = await openWithSamples(host, 1);
    const error = await errorOf(session.score(input, new AbortController().signal));
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toContain("fake Smart Turn inference failure at run 1");
    expect(await session.score(input, new AbortController().signal)).toBe(0.6);
    await host.close();
  });

  it("a worker exit rejects score with turn_detector_error", async () => {
    const workers = createFakeSmartTurnWorkers({ exitAtRun: 1 });
    const host = hostWith(workers);
    const session = await openWithSamples(host, 1);
    const error = await errorOf(session.score(input, new AbortController().signal));
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toBe("The Smart Turn worker stopped with the exit code 1.");
    expect(host.stats.workerAlive).toBe(false);
  });

  it("an error event of the worker rejects the running score with turn_detector_error", async () => {
    const runner = heldRunner();
    const workers = createFakeSmartTurnWorkers({ runner });
    const host = hostWith(workers);
    const session = await openWithSamples(host, 1);
    const pending = errorOf(session.score(input, new AbortController().signal));
    await vi.waitFor(() => expect(runner.started).toBe(1));
    workers.handles[0]!.emitError(new Error("worker crashed"));
    const error = await pending;
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toBe("The Smart Turn worker failed: worker crashed");
  });

  it("after a worker exit, a later ready() starts a new worker, and stats.verifications stays 1", async () => {
    const workers = createFakeSmartTurnWorkers({ exitAtRun: 1, runner: fakeSmartTurnRunner({ probability: 0.3 }) });
    const host = hostWith(workers);
    const session = await openWithSamples(host, 1);
    expectCode(await errorOf(session.score(input, new AbortController().signal)), "turn_detector_error");
    await host.ready();
    expect(workers.handles).toHaveLength(2);
    expect(host.stats).toMatchObject({ verifications: 1, workerStarts: 2, workerAlive: true });
    const next = await openWithSamples(host, 2);
    expect(await next.score(input, new AbortController().signal)).toBe(0.3);
    // An open session of the old worker also gets the new worker.
    expect(await session.score(input, new AbortController().signal)).toBe(0.3);
    expect(workers.handles).toHaveLength(2);
    await host.close();
  });

  it("a request that cannot be posted rejects with turn_detector_error, and the next request runs", async () => {
    const handle = new ManualHandle();
    handle.throwAtPost = 1;
    const host = hostWith({ createWorker: () => handle });
    const ready = host.ready();
    await vi.waitFor(() => expect(host.stats.workerStarts).toBe(1));
    handle.emit("message", { type: "ready" });
    await ready;
    const a = errorOf(host.score({}, Int16Array.of(1), new AbortController().signal));
    const b = host.score({}, Int16Array.of(2), new AbortController().signal);
    const error = await a;
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toBe("The Smart Turn request was not sent: could not clone the message");
    await vi.waitFor(() => expect(handle.posted).toHaveLength(2));
    const second = handle.posted[1] as Extract<SmartTurnWorkerRequest, { type: "score" }>;
    expect(second.samples[0]).toBe(2);
    handle.emit("message", { type: "result", requestId: second.requestId, probability: 0.2, preparationMs: 1, inferenceMs: 2 });
    expect((await b).probability).toBe(0.2);
    await host.close();
  });

  it("a reply with an unknown requestId and the messages of a stopped worker are ignored", async () => {
    const handles: ManualHandle[] = [];
    const host = hostWith({
      createWorker: () => {
        const handle = new ManualHandle();
        handles.push(handle);
        return handle;
      },
    });
    const ready = host.ready();
    await vi.waitFor(() => expect(handles).toHaveLength(1));
    const first = handles[0]!;
    first.emit("message", { type: "ready" });
    await ready;
    // No request runs: a result is ignored.
    first.emit("message", { type: "result", requestId: 99, probability: 0.5, preparationMs: 1, inferenceMs: 1 });
    const pending = host.score({}, Int16Array.of(1), new AbortController().signal);
    await vi.waitFor(() => expect(first.posted).toHaveLength(1));
    const request = first.posted[0] as Extract<SmartTurnWorkerRequest, { type: "score" }>;
    first.emit("message", { type: "error", requestId: request.requestId + 1, message: "other request" });
    expect(host.stats.running).toBe(true);
    first.emit("message", { type: "result", requestId: request.requestId, probability: 0.8, preparationMs: 1, inferenceMs: 1 });
    expect((await pending).probability).toBe(0.8);
    first.emit("exit", 1);
    first.emit("message", { type: "ready" });
    expect(host.stats.workerAlive).toBe(false);
    const again = host.ready();
    await vi.waitFor(() => expect(handles).toHaveLength(2));
    handles[1]!.emit("message", { type: "ready" });
    await again;
    expect(host.stats.workerStarts).toBe(2);
    await host.close();
  });
});

describe("SmartTurnWorkerHost with fake workers: close", () => {
  it("close posts shutdown, calls terminate after the close timeout, and close is idempotent", async () => {
    // A worker that exits on shutdown: no terminate().
    const workers = createFakeSmartTurnWorkers();
    const host = hostWith(workers);
    await host.ready();
    const handle = workers.handles[0]!;
    await host.close();
    expect(handle.posted.filter((m) => m.type === "shutdown")).toHaveLength(1);
    expect(handle.exited).toBe(true);
    expect(handle.terminateCalls).toBe(0);
    await host.close();
    expect(handle.posted.filter((m) => m.type === "shutdown")).toHaveLength(1);

    // A worker that does not exit on shutdown: its release never ends, so terminate() after 50 ms.
    const stuck: SmartTurnRunner = { ...fakeSmartTurnRunner(), release: () => new Promise<void>(() => undefined) };
    const stuckWorkers = createFakeSmartTurnWorkers({ runner: stuck });
    const stuckHost = hostWith(stuckWorkers, { closeTimeoutMs: 50 });
    await stuckHost.ready();
    const started = performance.now();
    const closing = stuckHost.close();
    expect(stuckHost.close()).toBe(closing);
    await closing;
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    const stuckHandle = stuckWorkers.handles[0]!;
    expect(stuckHandle.posted.filter((m) => m.type === "shutdown")).toHaveLength(1);
    expect(stuckHandle.terminateCalls).toBe(1);
    expect(stuckHost.stats.workerAlive).toBe(false);
    await stuckHost.close();
    expect(stuckHandle.terminateCalls).toBe(1);
  });

  it("close rejects the running and the queued requests, and later calls, with turn_detector_error", async () => {
    const runner = heldRunner();
    const workers = createFakeSmartTurnWorkers({ runner });
    const host = hostWith(workers);
    const a = await openWithSamples(host, 1);
    const b = await openWithSamples(host, 2);
    const running = errorOf(a.score(input, new AbortController().signal));
    await vi.waitFor(() => expect(runner.started).toBe(1));
    const queued = errorOf(b.score(input, new AbortController().signal));
    await flush();
    const closing = host.close();
    expectCode(await running, "turn_detector_error");
    expectCode(await queued, "turn_detector_error");
    expect(host.stats).toMatchObject({ queued: 0, running: false });
    runner.finishNext(0.5);
    await closing;
    expect((await errorOf(host.ready())) as Error).toMatchObject({ code: "turn_detector_error", message: "The Smart Turn host is closed." });
    expectCode(await errorOf(host.score({}, Int16Array.of(1), new AbortController().signal)), "turn_detector_error");
    expectCode(await errorOf(new SmartTurnTurnDetectorAdapter({ host }).open()), "turn_detector_error");
  });

  it("close while the model loads rejects ready() with turn_detector_error", async () => {
    const handle = new ManualHandle();
    const host = hostWith({ createWorker: () => handle });
    const ready = errorOf(host.ready());
    await vi.waitFor(() => expect(host.stats.workerStarts).toBe(1));
    const closing = host.close();
    expectCode(await ready, "turn_detector_error");
    expect(handle.posted).toEqual([{ type: "shutdown" }]);
    await closing;
    expect(handle.terminateCalls).toBe(1);
  });

  it("close before the end of the file check starts no worker", async () => {
    const workers = createFakeSmartTurnWorkers();
    const host = hostWith(workers);
    const ready = errorOf(host.ready());
    await host.close();
    expectCode(await ready, "turn_detector_error");
    expect(workers.handles).toHaveLength(0);
    expect(host.stats.verifications).toBe(1);
  });
});

describe("verifySmartTurnModelFile: other read failures", () => {
  it("a path that the OS cannot stat (a NUL character) rejects with turn_detector_error and the cause", async () => {
    const bad = path.join(dir, "bad\0name.onnx");
    const error = await errorOf(verifySmartTurnModelFile(bad, expected));
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toMatch(new RegExp(`^The Smart Turn model file .+ cannot be read: `));
  });

  it("a folder with the expected size rejects with turn_detector_error when the hash cannot be read", async () => {
    const folder = path.join(dir, "folder.onnx");
    await mkdir(folder, { recursive: true });
    const size = (await stat(folder)).size;
    const error = await errorOf(verifySmartTurnModelFile(folder, { bytes: size, sha256: expected.sha256 }));
    expectCode(error, "turn_detector_error");
    expect((error as Error).message).toContain(`The Smart Turn model file ${folder} cannot be read: `);
  });
});

describe("SmartTurnWorkerHost with the default createWorker", () => {
  it(
    "createSmartTurnWorker starts a real worker thread: a garbage model file gives turn_detector_error, and close() does not hang",
    async () => {
      const garbage = new TextEncoder().encode("garbage bytes, not an ONNX model");
      const file = path.join(dir, "garbage-default.onnx");
      await writeFile(file, garbage);
      const env: Record<string, string | undefined> = {};
      const host = new SmartTurnWorkerHost({
        modelPath: file,
        expected: { bytes: garbage.byteLength, sha256: createHash("sha256").update(garbage).digest("hex") },
        env,
      });
      try {
        const error = await errorOf(host.ready());
        expectCode(error, "turn_detector_error");
        expect((error as Error).message).toContain("The Smart Turn model did not load");
        expect(env.ORT_DISABLE_TELEMETRY).toBe("1");
      } finally {
        await host.close();
      }
      expect(host.stats).toMatchObject({ workerStarts: 1, workerAlive: false });
      expect(typeof createSmartTurnWorker).toBe("function");
    },
    60_000,
  );
});
