// Locked test of subtask S1 (run 20261228-2125-stfix, item f1). The verifier wrote it before the code.
// The time limit of open(), and the option load of the fake workers that these tests use.
// The timers are fake (setTimeout and clearTimeout only). The host examines a small temp file with real I/O.
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakeSmartTurnWorkers,
  type FakeSmartTurnWorkers,
  type FakeSmartTurnWorkersOptions,
} from "../fakes/fake-smart-turn-worker.js";
import { AdapterError, type TurnDetectorSession } from "../types.js";
import { turnDetectorError } from "./errors.js";
import { SmartTurnWorkerHost, type SmartTurnScoreHost } from "./smart-turn-host.js";
import type { SmartTurnWorkerReply } from "./smart-turn-worker.js";
import { SMART_TURN_OPEN_TIMEOUT_MS, SmartTurnTurnDetectorAdapter, SmartTurnTurnDetectorSession } from "./smart-turn.js";

const LIMIT_MESSAGE = "The Smart Turn detector did not open in 5000 ms.";
const DATA = { kind: "smart-turn-worker", modelPath: "D:/fake/model.onnx" } as const;

let dir: string;
let modelPath: string;
let expected: { readonly bytes: number; readonly sha256: string };

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-open-limit-"));
  const bytes = new TextEncoder().encode("a fake Smart Turn model file for the open limit");
  modelPath = path.join(dir, "fake-model.onnx");
  await writeFile(modelPath, bytes);
  expected = { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Lets the pending microtasks and I/O callbacks run. It uses no timer. */
async function flush(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Waits for the condition with setImmediate, because setTimeout is fake. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 20_000 && !condition(); i += 1) await flush(1);
  expect(condition()).toBe(true);
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void; readonly reject: (error: Error) => void } {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const never = (): Promise<void> => new Promise<void>(() => undefined);

function setup(load?: FakeSmartTurnWorkersOptions["load"]): { readonly host: SmartTurnWorkerHost; readonly workers: FakeSmartTurnWorkers } {
  const workers = createFakeSmartTurnWorkers(load === undefined ? {} : { load });
  const host = new SmartTurnWorkerHost({ modelPath, expected, env: {}, closeTimeoutMs: 50, createWorker: workers.createWorker });
  return { host, workers };
}

/** A score host whose ready() is the given function. It starts no worker. */
function scoreHost(ready: () => Promise<void>): SmartTurnScoreHost {
  return { ready, score: () => Promise.reject(new Error("no score call in this test")) };
}

interface Tracked {
  state: "pending" | "resolved" | "rejected";
  session?: TurnDetectorSession;
  error?: unknown;
}

function track(promise: Promise<TurnDetectorSession>): Tracked {
  const tracked: Tracked = { state: "pending" };
  promise.then(
    (session) => {
      tracked.state = "resolved";
      tracked.session = session;
    },
    (error: unknown) => {
      tracked.state = "rejected";
      tracked.error = error;
    },
  );
  return tracked;
}

function expectLimitError(tracked: Tracked): void {
  expect(tracked.state).toBe("rejected");
  expect(tracked.error).toBeInstanceOf(AdapterError);
  expect(tracked.error).toMatchObject({ stage: "vad", code: "turn_detector_error", message: LIMIT_MESSAGE });
}

async function closeHost(host: SmartTurnWorkerHost): Promise<void> {
  const closing = host.close();
  await vi.advanceTimersByTimeAsync(50);
  await closing;
}

describe("the time limit of open()", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is 5000 ms", () => {
    expect(SMART_TURN_OPEN_TIMEOUT_MS).toBe(5000);
  });

  it("a worker that never loads: open() is pending at 4999 ms and rejects with turn_detector_error at 5000 ms", async () => {
    const { host, workers } = setup(never);
    const opening = track(new SmartTurnTurnDetectorAdapter({ host }).open());
    await until(() => workers.handles.length === 1);
    await vi.advanceTimersByTimeAsync(4999);
    await flush();
    expect(opening.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expectLimitError(opening);
    expect(vi.getTimerCount()).toBe(0);
    expect(host.stats.workerStarts).toBe(1);
    await closeHost(host);
  });

  it("the limit covers all of ready(), also with no worker", async () => {
    const opening = track(new SmartTurnTurnDetectorAdapter({ host: scoreHost(never) }).open());
    await vi.advanceTimersByTimeAsync(4999);
    await flush();
    expect(opening.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expectLimitError(opening);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("each open() has its own limit", async () => {
    const { host, workers } = setup(never);
    const adapter = new SmartTurnTurnDetectorAdapter({ host });
    const first = track(adapter.open());
    await until(() => workers.handles.length === 1);
    await vi.advanceTimersByTimeAsync(2000);
    const second = track(adapter.open());
    await vi.advanceTimersByTimeAsync(3000);
    await flush();
    expectLimitError(first);
    expect(second.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1999);
    await flush();
    expect(second.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expectLimitError(second);
    expect(host.stats.workerStarts).toBe(1);
    await closeHost(host);
  });

  it("an open() that resolves leaves no timer", async () => {
    const load = deferred();
    const { host, workers } = setup(() => load.promise);
    const opening = track(new SmartTurnTurnDetectorAdapter({ host }).open());
    await until(() => workers.handles.length === 1);
    await vi.advanceTimersByTimeAsync(4999);
    load.resolve();
    await flush();
    expect(opening.state).toBe("resolved");
    expect(opening.session).toBeInstanceOf(SmartTurnTurnDetectorSession);
    expect(vi.getTimerCount()).toBe(0);
    await closeHost(host);
  });

  it("an open() whose ready() rejects gives that same error and leaves no timer", async () => {
    const failure = turnDetectorError("no model file");
    const opening = track(new SmartTurnTurnDetectorAdapter({ host: scoreHost(() => Promise.reject(failure)) }).open());
    await flush();
    expect(opening.state).toBe("rejected");
    expect(opening.error).toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a load that ends after the limit gives no session for that open(), and a later open() uses the same worker", async () => {
    const load = deferred();
    const { host, workers } = setup(() => load.promise);
    const adapter = new SmartTurnTurnDetectorAdapter({ host });
    const late = track(adapter.open());
    await until(() => workers.handles.length === 1);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expectLimitError(late);
    load.resolve();
    await flush();
    expectLimitError(late);
    expect(late.session).toBeUndefined();
    const next = track(adapter.open());
    await flush();
    expect(next.state).toBe("resolved");
    expect(host.stats.workerStarts).toBe(1);
    expect(workers.handles).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    await closeHost(host);
  });

  it("a load that fails after the limit gives no unhandled rejection, and a later open() rejects with the load error", async () => {
    const load = deferred();
    const { host, workers } = setup(() => load.promise);
    const adapter = new SmartTurnTurnDetectorAdapter({ host });
    const late = track(adapter.open());
    await until(() => workers.handles.length === 1);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expectLimitError(late);
    // Vitest fails the run if a rejection has no handler.
    load.reject(new Error("bad model"));
    await flush();
    const next = track(adapter.open());
    await flush();
    expect(next.state).toBe("rejected");
    expect(next.error).toMatchObject({
      stage: "vad",
      code: "turn_detector_error",
      message: "The Smart Turn model did not load: bad model",
    });
    expect(vi.getTimerCount()).toBe(0);
    await host.close();
  });
});

describe("the option load of createFakeSmartTurnWorkers", () => {
  it("the ready reply comes only after the promise of the load resolves", async () => {
    const load = deferred();
    const { createWorker } = createFakeSmartTurnWorkers({ load: () => load.promise });
    const replies: SmartTurnWorkerReply[] = [];
    createWorker(DATA).on("message", (reply) => replies.push(reply));
    await flush();
    expect(replies).toEqual([]);
    load.resolve();
    await flush();
    expect(replies).toEqual([{ type: "ready" }]);
  });

  it("a load that never settles gives no reply, and a rejection gives 1 load_error reply", async () => {
    const hung = createFakeSmartTurnWorkers({ load: never });
    const hungReplies: SmartTurnWorkerReply[] = [];
    hung.createWorker(DATA).on("message", (reply) => hungReplies.push(reply));
    const failed = createFakeSmartTurnWorkers({ load: () => Promise.reject(new Error("bad model")) });
    const failedReplies: SmartTurnWorkerReply[] = [];
    failed.createWorker(DATA).on("message", (reply) => failedReplies.push(reply));
    await flush();
    expect(hungReplies).toEqual([]);
    expect(failedReplies).toEqual([{ type: "load_error", message: "The Smart Turn model did not load: bad model" }]);
  });

  it("the load gets the 1-based number of the worker of its createFakeSmartTurnWorkers call", async () => {
    const seen: string[] = [];
    const make = (name: string): FakeSmartTurnWorkers =>
      createFakeSmartTurnWorkers({
        load: (worker) => {
          seen.push(`${name}${worker}`);
          return Promise.resolve();
        },
      });
    const a = make("a");
    a.createWorker(DATA);
    a.createWorker(DATA);
    make("b").createWorker(DATA);
    await flush();
    expect([...seen].sort()).toEqual(["a1", "a2", "b1"]);
  });
});
