// Locked test of subtask S3 (run 20261228-2125-stfix, item f3). The verifier wrote it before the code.
// An exit of the Smart Turn worker: the running request rejects, the queued requests stay for a new worker, and the
// host does a maximum of 3 restarts in 60 s. A restart is each worker start after the first one.
// The test drives each fake worker by hand and gives the clock of the restart limit with the option now.
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AdapterError } from "../types.js";
import {
  SMART_TURN_MAX_RESTARTS,
  SMART_TURN_RESTART_WINDOW_MS,
  type SmartTurnScoreResult,
  type SmartTurnWorkerHandle,
  SmartTurnWorkerHost,
} from "./smart-turn-host.js";
import type { SmartTurnWorkerReply, SmartTurnWorkerRequest } from "./smart-turn-worker.js";

const LIMIT_MESSAGE = "The Smart Turn worker had 3 restarts in 60 s. The host starts no new worker now.";
const exitMessage = (code: number): string => `The Smart Turn worker stopped with the exit code ${code}.`;

type ScoreMessage = Extract<SmartTurnWorkerRequest, { type: "score" }>;

/** A worker handle that sends no reply by itself. */
class ManualHandle implements SmartTurnWorkerHandle {
  readonly posted: SmartTurnWorkerRequest[] = [];
  terminateCalls = 0;
  readonly #listeners = new Map<string, ((value: never) => void)[]>();

  postMessage(message: SmartTurnWorkerRequest): void {
    this.posted.push(message);
  }

  on(event: string, listener: (value: never) => void): this {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: "message", value: SmartTurnWorkerReply): void;
  emit(event: "error", value: Error): void;
  emit(event: "exit", value: number): void;
  emit(event: string, value: unknown): void {
    for (const listener of this.#listeners.get(event) ?? []) (listener as (v: unknown) => void)(value);
  }

  terminate(): Promise<number> {
    this.terminateCalls += 1;
    this.emit("exit", 1);
    return Promise.resolve(1);
  }

  ref(): void {}

  unref(): void {}

  get scores(): ScoreMessage[] {
    return this.posted.filter((message): message is ScoreMessage => message.type === "score");
  }

  /** The ready reply of the worker. */
  ready(): void {
    this.emit("message", { type: "ready" });
  }

  /** The result of the score request with this index. */
  reply(index: number, probability: number): void {
    const request = this.scores[index];
    if (request === undefined) throw new Error(`no score request ${index}`);
    this.emit("message", { type: "result", requestId: request.requestId, probability, preparationMs: 1, inferenceMs: 2 });
  }
}

interface Tracked<T> {
  state: "pending" | "resolved" | "rejected";
  value?: T;
  error?: unknown;
}

function track<T>(promise: Promise<T>): Tracked<T> {
  const tracked: Tracked<T> = { state: "pending" };
  promise.then(
    (value) => {
      tracked.state = "resolved";
      tracked.value = value;
    },
    (error: unknown) => {
      tracked.state = "rejected";
      tracked.error = error;
    },
  );
  return tracked;
}

/** Lets 20 microtasks run, but no timer and no I/O callback: the result is there "at once". */
async function microtasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** Lets the pending microtasks and I/O callbacks run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function expectRejected(tracked: Tracked<unknown>, message: string, code = "turn_detector_error"): void {
  expect(tracked.state).toBe("rejected");
  expect(tracked.error).toBeInstanceOf(AdapterError);
  expect(tracked.error).toMatchObject({ stage: "vad", code });
  expect((tracked.error as Error).message).toBe(message);
}

function expectAborted(tracked: Tracked<unknown>): void {
  expect(tracked.state).toBe("rejected");
  expect(tracked.error).toBeInstanceOf(AdapterError);
  expect(tracked.error).toMatchObject({ stage: "vad", code: "aborted" });
}

const signal = (): AbortSignal => new AbortController().signal;
const samples = (first: number): Int16Array => Int16Array.of(first, first + 1, first + 2);

let dir: string;
let modelPath: string;
let expected: { readonly bytes: number; readonly sha256: string };

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-restart-"));
  const bytes = new TextEncoder().encode("a fake Smart Turn model file for the restart test");
  modelPath = path.join(dir, "fake-model.onnx");
  await writeFile(modelPath, bytes);
  expected = { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Setup {
  readonly host: SmartTurnWorkerHost;
  readonly workers: ManualHandle[];
  /** The clock of the restart limit, in ms. */
  readonly clock: { now: number };
  /** createWorker throws this error while it is set. */
  readonly failure: { error: Error | null; throws: number };
}

function setup(options: { readonly ownClock?: boolean } = {}): Setup {
  const workers: ManualHandle[] = [];
  const clock = { now: 1_000_000 };
  const failure: Setup["failure"] = { error: null, throws: 0 };
  const host = new SmartTurnWorkerHost({
    modelPath,
    expected,
    env: {},
    closeTimeoutMs: 50,
    createWorker: () => {
      if (failure.error !== null) {
        failure.throws += 1;
        throw failure.error;
      }
      const handle = new ManualHandle();
      workers.push(handle);
      return handle;
    },
    ...(options.ownClock === true ? {} : { now: () => clock.now }),
  });
  return { host, workers, clock, failure };
}

/** ready() of the host with the ready reply of the worker with this 1-based number. */
async function startWorker(s: Setup, number: number): Promise<ManualHandle> {
  const ready = track(s.host.ready());
  await vi.waitFor(() => expect(s.workers).toHaveLength(number));
  const worker = s.workers[number - 1]!;
  worker.ready();
  await microtasks();
  expect(ready.state).toBe("resolved");
  return worker;
}

/** Worker 1 runs a request, and 1 request of another owner is in the queue. */
async function runningAndQueued(s: Setup): Promise<{
  readonly first: ManualHandle;
  readonly running: Tracked<SmartTurnScoreResult>;
  readonly queued: Tracked<SmartTurnScoreResult>;
}> {
  const first = await startWorker(s, 1);
  const running = track(s.host.score({ owner: "a" }, samples(10), signal()));
  const queued = track(s.host.score({ owner: "b" }, samples(20), signal()));
  await microtasks();
  expect(first.scores).toHaveLength(1);
  expect(s.host.stats).toMatchObject({ running: true, queued: 1 });
  return { first, running, queued };
}

async function closeHost(s: Setup): Promise<void> {
  const last = s.workers.at(-1);
  const closing = s.host.close();
  if (s.host.stats.workerAlive) last?.emit("exit", 0);
  await closing;
}

describe("SmartTurnWorkerHost: 1 restart", () => {
  it("has the limit of 3 restarts in 60 s", () => {
    expect(SMART_TURN_MAX_RESTARTS).toBe(3);
    expect(SMART_TURN_RESTART_WINDOW_MS).toBe(60_000);
  });

  it("an exit rejects only the running request, and the 2 queued requests run in the new worker in sequence", async () => {
    const s = setup();
    const first = await startWorker(s, 1);
    const running = track(s.host.score({ owner: "a" }, samples(10), signal()));
    const b = track(s.host.score({ owner: "b" }, samples(20), signal()));
    const c = track(s.host.score({ owner: "c" }, samples(30), signal()));
    await microtasks();
    expect(first.scores).toHaveLength(1);

    first.emit("exit", 9);
    // The new worker starts in the event callback, with no other call of the host.
    expect(s.host.stats).toEqual({ verifications: 1, workerStarts: 2, workerAlive: true, queued: 2, running: false });
    await flush();
    expectRejected(running, exitMessage(9));
    expect([b.state, c.state]).toEqual(["pending", "pending"]);
    const second = s.workers[1]!;
    expect(second.scores).toHaveLength(0);

    second.ready();
    await microtasks();
    expect(second.scores).toHaveLength(1);
    expect([...second.scores[0]!.samples]).toEqual([20, 21, 22]);
    second.reply(0, 0.2);
    await microtasks();
    expect(b.value?.probability).toBe(0.2);
    expect(second.scores).toHaveLength(2);
    expect([...second.scores[1]!.samples]).toEqual([30, 31, 32]);
    second.reply(1, 0.3);
    await microtasks();
    expect(c.value).toEqual({ probability: 0.3, preparationMs: 1, inferenceMs: 2 });
    expect(running.state).toBe("rejected");
    expect(first.scores).toHaveLength(1);
    expect(s.host.stats).toEqual({ verifications: 1, workerStarts: 2, workerAlive: true, queued: 0, running: false });
    await closeHost(s);
  });

  it("an error event and the exit event after it are 1 stop: 1 new worker, and the old exit does not stop it", async () => {
    const s = setup();
    const { first, running, queued } = await runningAndQueued(s);
    first.emit("error", new Error("worker crashed"));
    expect(s.host.stats).toMatchObject({ workerStarts: 2, workerAlive: true, queued: 1 });
    first.emit("exit", 1);
    await flush();
    expectRejected(running, "The Smart Turn worker failed: worker crashed");
    expect(s.host.stats).toMatchObject({ workerStarts: 2, workerAlive: true, queued: 1 });
    s.workers[1]!.ready();
    await microtasks();
    s.workers[1]!.reply(0, 0.6);
    await microtasks();
    expect(queued.value?.probability).toBe(0.6);

    // The 2 events count as 1 restart: 2 more restarts are permitted.
    for (const number of [2, 3]) {
      s.workers[number - 1]!.emit("exit", 1);
      await startWorker(s, number + 1);
    }
    s.workers[3]!.emit("exit", 1);
    const limited = track(s.host.ready());
    await flush();
    expectRejected(limited, LIMIT_MESSAGE);
    expect(s.host.stats.workerStarts).toBe(4);
    await closeHost(s);
  });

  it("an exit in the load of the new worker keeps the queued requests for the next worker", async () => {
    const s = setup();
    const { first, running, queued } = await runningAndQueued(s);
    first.emit("exit", 1);
    // This request comes during the load of worker 2.
    const later = track(s.host.score({ owner: "c" }, samples(30), signal()));
    // A ready() call that waits for worker 2 rejects with the exit of worker 2.
    const waiting = track(s.host.ready());
    await microtasks();
    s.workers[1]!.emit("exit", 2);
    expect(s.host.stats).toMatchObject({ workerStarts: 3, workerAlive: true, queued: 2 });
    await flush();
    expectRejected(running, exitMessage(1));
    expectRejected(waiting, exitMessage(2));
    expect([queued.state, later.state]).toEqual(["pending", "pending"]);

    const third = s.workers[2]!;
    third.ready();
    await microtasks();
    third.reply(0, 0.4);
    await microtasks();
    third.reply(1, 0.5);
    await microtasks();
    expect(third.scores.map((message) => message.samples[0])).toEqual([20, 30]);
    expect(queued.value?.probability).toBe(0.4);
    expect(later.value?.probability).toBe(0.5);
    await closeHost(s);
  });

  it("an exit in the first load keeps a request that waits for it, and ready() rejects", async () => {
    const s = setup();
    const ready = track(s.host.ready());
    const queued = track(s.host.score({ owner: "b" }, samples(20), signal()));
    await vi.waitFor(() => expect(s.workers).toHaveLength(1));
    await microtasks();
    s.workers[0]!.emit("exit", 5);
    await flush();
    expectRejected(ready, exitMessage(5));
    expect(queued.state).toBe("pending");
    expect(s.host.stats).toMatchObject({ verifications: 1, workerStarts: 2, workerAlive: true, queued: 1 });
    s.workers[1]!.ready();
    await microtasks();
    s.workers[1]!.reply(0, 0.7);
    await microtasks();
    expect(queued.value?.probability).toBe(0.7);
    await closeHost(s);
  });

  it("an abort of a kept request rejects it at once with the code aborted, and it does not run", async () => {
    const s = setup();
    const first = await startWorker(s, 1);
    const controller = new AbortController();
    const running = track(s.host.score({ owner: "a" }, samples(10), signal()));
    const aborted = track(s.host.score({ owner: "b" }, samples(20), controller.signal));
    const kept = track(s.host.score({ owner: "c" }, samples(30), signal()));
    await microtasks();
    first.emit("exit", 1);
    await flush();
    expect(running.state).toBe("rejected");
    controller.abort();
    await microtasks();
    expectAborted(aborted);
    expect(s.host.stats).toMatchObject({ workerStarts: 2, queued: 1 });
    s.workers[1]!.ready();
    await microtasks();
    expect(s.workers[1]!.scores.map((message) => message.samples[0])).toEqual([30]);
    s.workers[1]!.reply(0, 0.3);
    await flush();
    expect(kept.value?.probability).toBe(0.3);
    expect(s.workers[1]!.scores).toHaveLength(1);
    await closeHost(s);
  });

  it("a newer request of the same owner replaces its kept request, which rejects with the code aborted", async () => {
    const s = setup();
    const first = await startWorker(s, 1);
    const owner = { owner: "b" };
    track(s.host.score({ owner: "a" }, samples(10), signal()));
    const older = track(s.host.score(owner, samples(20), signal()));
    await microtasks();
    first.emit("exit", 1);
    await flush();
    expect(older.state).toBe("pending");
    const newer = track(s.host.score(owner, samples(40), signal()));
    await microtasks();
    expectAborted(older);
    expect(s.host.stats).toMatchObject({ workerStarts: 2, queued: 1 });
    s.workers[1]!.ready();
    await microtasks();
    s.workers[1]!.reply(0, 0.8);
    await flush();
    expect(newer.value?.probability).toBe(0.8);
    expect(s.workers[1]!.scores.map((message) => message.samples[0])).toEqual([40]);
    await closeHost(s);
  });
});

describe("SmartTurnWorkerHost: the restart limit", () => {
  it("the fourth stop in 60 s rejects the queued request with its exit, and a worker starts again when the oldest restart is 60000 ms old", async () => {
    const s = setup();
    const { first, running, queued } = await runningAndQueued(s);
    const start = s.clock.now;
    // The restarts are at start + 1000, start + 2000 and start + 3000.
    [first, 1, 2].forEach((worker, i) => {
      s.clock.now = start + 1000 * (i + 1);
      (typeof worker === "number" ? s.workers[worker]! : worker).emit("exit", 11 + i);
      expect(s.host.stats).toMatchObject({ workerStarts: i + 2, workerAlive: true, queued: 1 });
    });
    await flush();
    expectRejected(running, exitMessage(11));
    expect(queued.state).toBe("pending");

    s.clock.now = start + 4000;
    s.workers[3]!.emit("exit", 14);
    await flush();
    expectRejected(queued, exitMessage(14));
    expect(s.host.stats).toEqual({ verifications: 1, workerStarts: 4, workerAlive: false, queued: 0, running: false });

    const ready = track(s.host.ready());
    const score = track(s.host.score({ owner: "c" }, samples(30), signal()));
    await flush();
    expectRejected(ready, LIMIT_MESSAGE);
    expectRejected(score, LIMIT_MESSAGE);
    expect(s.host.stats).toMatchObject({ workerStarts: 4, workerAlive: false, queued: 0 });

    // The first restart is 59999 ms old.
    s.clock.now = start + 1000 + 59_999;
    const early = track(s.host.ready());
    await flush();
    expectRejected(early, LIMIT_MESSAGE);
    expect(s.host.stats.workerStarts).toBe(4);

    // The first restart is 60000 ms old.
    s.clock.now = start + 1000 + 60_000;
    const fifth = await startWorker(s, 5);
    expect(s.host.stats).toMatchObject({ verifications: 1, workerStarts: 5, workerAlive: true });
    const after = track(s.host.score({ owner: "c" }, samples(50), signal()));
    await microtasks();
    fifth.reply(0, 0.55);
    await microtasks();
    expect(after.value?.probability).toBe(0.55);

    // The window moves: the restarts at start + 2000, start + 3000 and start + 61000 count now.
    s.clock.now = start + 61_999;
    fifth.emit("exit", 15);
    const again = track(s.host.ready());
    await flush();
    expectRejected(again, LIMIT_MESSAGE);
    s.clock.now = start + 62_000;
    await startWorker(s, 6);
    await closeHost(s);
  });

  it("an exit with no queued request starts no worker, and each later start by ready() or score() counts as a restart", async () => {
    const s = setup();
    const first = await startWorker(s, 1);
    first.emit("exit", 1);
    await flush();
    expect(s.host.stats).toMatchObject({ workerStarts: 1, workerAlive: false });

    // Restart 1 by ready(), restart 2 by score(), restart 3 by ready().
    (await startWorker(s, 2)).emit("exit", 1);
    await flush();
    expect(s.host.stats).toMatchObject({ workerStarts: 2, workerAlive: false });
    const score = track(s.host.score({ owner: "a" }, samples(10), signal()));
    await vi.waitFor(() => expect(s.workers).toHaveLength(3));
    s.workers[2]!.ready();
    await microtasks();
    s.workers[2]!.reply(0, 0.9);
    await microtasks();
    expect(score.value?.probability).toBe(0.9);
    s.workers[2]!.emit("exit", 1);
    (await startWorker(s, 4)).emit("exit", 1);

    const limited = track(s.host.ready());
    await flush();
    expectRejected(limited, LIMIT_MESSAGE);
    expect(s.host.stats).toMatchObject({ workerStarts: 4, workerAlive: false });
    await closeHost(s);
  });

  it("the limit also applies with the default clock", async () => {
    const s = setup({ ownClock: true });
    const { queued } = await runningAndQueued(s);
    for (let i = 0; i < 4; i += 1) s.workers[i]!.emit("exit", 21 + i);
    await flush();
    expectRejected(queued, exitMessage(24));
    expect(s.host.stats.workerStarts).toBe(4);
    const ready = track(s.host.ready());
    await flush();
    expectRejected(ready, LIMIT_MESSAGE);
    await closeHost(s);
  });
});

describe("SmartTurnWorkerHost: stops that give no restart", () => {
  it("a load_error of the first worker rejects the queued request and later calls, and the exit after it starts no worker", async () => {
    const s = setup();
    const ready = track(s.host.ready());
    const queued = track(s.host.score({ owner: "b" }, samples(20), signal()));
    await vi.waitFor(() => expect(s.workers).toHaveLength(1));
    s.workers[0]!.emit("message", { type: "load_error", message: "other tensor names" });
    s.workers[0]!.emit("exit", 0);
    await flush();
    expectRejected(ready, "other tensor names");
    expectRejected(queued, "other tensor names");
    const later = track(s.host.score({ owner: "c" }, samples(30), signal()));
    await flush();
    expectRejected(later, "other tensor names");
    expect(s.host.stats).toMatchObject({ workerStarts: 1, workerAlive: false, queued: 0 });
    await closeHost(s);
  });

  it("a load_error of the new worker rejects the kept request and starts no worker", async () => {
    const s = setup();
    const { first, queued } = await runningAndQueued(s);
    first.emit("exit", 1);
    s.workers[1]!.emit("message", { type: "load_error", message: "other tensor names" });
    s.workers[1]!.emit("exit", 0);
    await flush();
    expectRejected(queued, "other tensor names");
    expect(s.host.stats).toMatchObject({ workerStarts: 2, workerAlive: false, queued: 0 });
    await closeHost(s);
  });

  it("after close(), an exit starts no worker", async () => {
    const s = setup();
    const { first, running, queued } = await runningAndQueued(s);
    const closing = track(s.host.close());
    first.emit("exit", 1);
    await flush();
    expect(closing.state).toBe("resolved");
    expectRejected(running, "The Smart Turn host is closed.");
    expectRejected(queued, "The Smart Turn host is closed.");
    expect(s.host.stats).toMatchObject({ workerStarts: 1, workerAlive: false, queued: 0 });
    expect(first.terminateCalls).toBe(0);
  });

  it("close() in the load of the new worker rejects the kept request, stops that worker and starts no other one", async () => {
    const s = setup();
    const { first, queued } = await runningAndQueued(s);
    first.emit("exit", 1);
    const second = s.workers[1]!;
    const closing = track(s.host.close());
    await flush();
    expectRejected(queued, "The Smart Turn host is closed.");
    expect(second.posted).toEqual([{ type: "shutdown" }]);
    second.emit("exit", 0);
    await flush();
    expect(closing.state).toBe("resolved");
    expect(second.terminateCalls).toBe(0);
    expect(s.host.stats).toMatchObject({ workerStarts: 2, workerAlive: false, queued: 0 });
  });

  it("a createWorker that throws in the restart gives no exception in the event callback, and the start counts as a restart", async () => {
    const s = setup();
    const { first, running, queued } = await runningAndQueued(s);
    const startMessage = "The Smart Turn worker did not start: no thread";
    s.failure.error = new Error("no thread");
    expect(() => first.emit("exit", 1)).not.toThrow();
    await flush();
    expectRejected(running, exitMessage(1));
    expectRejected(queued, startMessage);
    expect(s.failure.throws).toBe(1);
    expect(s.host.stats).toMatchObject({ workerAlive: false, queued: 0, running: false });

    const ready = track(s.host.ready());
    await flush();
    expectRejected(ready, startMessage);
    const score = track(s.host.score({ owner: "c" }, samples(30), signal()));
    await flush();
    expectRejected(score, startMessage);
    expect(s.failure.throws).toBe(3);
    // 3 restarts count, so the host does not call createWorker again in the window.
    const limited = track(s.host.ready());
    await flush();
    expectRejected(limited, LIMIT_MESSAGE);
    expect(s.failure.throws).toBe(3);

    s.failure.error = null;
    s.clock.now += 60_000;
    await startWorker(s, 2);
    await closeHost(s);
  });

  it("a createWorker that throws at the first start rejects ready() with turn_detector_error", async () => {
    const s = setup();
    s.failure.error = new Error("no thread");
    const ready = track(s.host.ready());
    await vi.waitFor(() => expect(ready.state).toBe("rejected"));
    expectRejected(ready, "The Smart Turn worker did not start: no thread");
    s.failure.error = null;
    await startWorker(s, 1);
    await closeHost(s);
  });

  it("ready() calls that wait at the same time share 1 failed start: they do not use the restart limit", async () => {
    const s = setup();
    const startMessage = "The Smart Turn worker did not start: no thread";
    s.failure.error = new Error("no thread");
    // The 5 calls wait for the same check of the model file and continue together.
    const first = [1, 2, 3, 4, 5].map(() => track(s.host.ready()));
    await vi.waitFor(() => expect(first.every(({ state }) => state === "rejected")).toBe(true));
    for (const ready of first) expectRejected(ready, startMessage);
    expect(s.failure.throws).toBe(1);

    // 5 sessions score together with no worker: 1 more start, which counts as 1 restart.
    await flush();
    const scores = [1, 2, 3, 4, 5].map((n) => track(s.host.score({ owner: n }, samples(n), signal())));
    await flush();
    for (const score of scores) expectRejected(score, startMessage);
    expect(s.failure.throws).toBe(2);
    expect(s.host.stats).toMatchObject({ queued: 0, running: false, workerStarts: 0 });

    // The next call starts a worker, with no wait for the end of the 60 s.
    s.failure.error = null;
    await startWorker(s, 1);
    await closeHost(s);
  });
});
