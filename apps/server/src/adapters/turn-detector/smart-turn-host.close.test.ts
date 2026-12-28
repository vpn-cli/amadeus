// close() of the Smart Turn host while the worker loads the model.
// A load blocks the worker thread, so the shutdown message waits for the end of the load. close() waits for the
// exit of the worker, for a maximum of the close limit. It calls terminate() only after that limit.
// The first 2 tests use fake workers and fake timers. The other 2 tests use a real worker thread that runs the real
// worker code with a fake model load. No test needs a model file.
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  createFakeSmartTurnWorkers,
  type FakeSmartTurnRunner,
  fakeSmartTurnRunner,
  type FakeSmartTurnWorkerHandle,
} from "../fakes/fake-smart-turn-worker.js";
import { AdapterError } from "../types.js";
import { SMART_TURN_WORKER_FILE, SmartTurnWorkerHost } from "./smart-turn-host.js";

let dir: string;
let modelPath: string;
let expected: { readonly bytes: number; readonly sha256: string };

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-close-"));
  const bytes = new TextEncoder().encode("a fake Smart Turn model file for the close test");
  modelPath = path.join(dir, "fake-model.onnx");
  await writeFile(modelPath, bytes);
  expected = { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The error of a promise that rejects. The handler is there at once, so there is no unhandled rejection. */
function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("The promise did not reject.");
    },
    (error: unknown) => error,
  );
}

function expectClosedError(error: unknown): void {
  expect(error).toBeInstanceOf(AdapterError);
  expect(error).toMatchObject({ stage: "vad", code: "turn_detector_error", message: "The Smart Turn host is closed." });
}

describe("close() during the model load, with the default close limit", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Lets the pending microtasks and I/O callbacks run. It uses no timer. */
  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  async function advance(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  }

  interface Closing {
    readonly host: SmartTurnWorkerHost;
    readonly handle: FakeSmartTurnWorkerHandle;
    readonly runner: FakeSmartTurnRunner;
    /** The error of the ready() call that waits for the load. */
    readonly ready: Promise<unknown>;
    readonly state: { closed: boolean };
  }

  /** Starts a worker with a model load of loadMs, and calls close() at the start of the load. */
  async function closeAtLoadStart(loadMs: number): Promise<Closing> {
    const runner = fakeSmartTurnRunner();
    const { createWorker, handles } = createFakeSmartTurnWorkers({
      runner,
      load: () => new Promise((resolve) => setTimeout(resolve, loadMs)),
    });
    const host = new SmartTurnWorkerHost({ modelPath, expected, env: {}, createWorker });
    const ready = errorOf(host.ready());
    // The check of the model file is real I/O. The virtual time does not move while the test waits for it.
    for (let i = 0; i < 20_000 && handles.length === 0; i += 1) await flush();
    const handle = handles[0]!;
    expect(handle.loads).toEqual([modelPath]);
    const state = { closed: false };
    void host.close().then(() => {
      state.closed = true;
    });
    await flush();
    return { host, handle, runner, ready, state };
  }

  it("a close during the load waits for the end of the load, and the worker stops with no terminate()", async () => {
    const { host, handle, runner, ready, state } = await closeAtLoadStart(1500);
    expectClosedError(await ready);
    await advance(1499);
    expect(state.closed).toBe(false);
    expect(handle.exited).toBe(false);
    expect(runner.releases).toBe(0);

    await advance(1);
    expect(state.closed).toBe(true);
    expect(handle.exited).toBe(true);
    expect(handle.terminateCalls).toBe(0);
    expect(runner.releases).toBe(1);
    expect(host.stats).toMatchObject({ workerStarts: 1, workerAlive: false });
    // close() cleared the timer of its limit.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a load that is longer than the close limit of 2000 ms: close() calls terminate() 1 time", async () => {
    const { host, handle, ready, state } = await closeAtLoadStart(2500);
    expectClosedError(await ready);
    await advance(1999);
    expect(handle.terminateCalls).toBe(0);
    expect(state.closed).toBe(false);

    await advance(1);
    expect(handle.terminateCalls).toBe(1);
    expect(state.closed).toBe(true);
    expect(host.stats).toMatchObject({ workerStarts: 1, workerAlive: false });

    // The end of the load comes after the stop, and it changes nothing.
    await advance(500);
    expect(handle.terminateCalls).toBe(1);
    expect(host.stats).toMatchObject({ workerStarts: 1, workerAlive: false });
  });
});

/** The indexes of the shared Int32Array between the test and its worker thread. */
const LOAD_STARTED = 0;
const CLOSE_CALLED = 1;
const LOAD_ENDED = 2;
const RELEASED = 3;
/** No code changes this value, so a wait for it blocks the thread for the full time of the wait. */
const NEVER = 4;

/**
 * The code of the worker thread. It runs startSmartTurnWorker of smart-turn-worker.ts with a model load that
 * blocks the thread for loadMs, as the native load of the model does. The load also does not end before the test
 * called close(). Thus the close is always in the load, also if the machine is slow.
 */
const BLOCKED_LOAD_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { workerFile, data, loadMs, shared } = workerData;
const state = new Int32Array(shared);
const loadModel = async () => {
  const end = performance.now() + loadMs;
  Atomics.store(state, ${LOAD_STARTED}, 1);
  Atomics.wait(state, ${CLOSE_CALLED}, 0);
  Atomics.wait(state, ${NEVER}, 0, Math.max(0, end - performance.now()));
  Atomics.store(state, ${LOAD_ENDED}, 1);
  return {
    inputNames: ["input_features"],
    outputNames: ["logits"],
    run: async () => 0.5,
    release: async () => {
      Atomics.add(state, ${RELEASED}, 1);
    },
  };
};
void import(workerFile).then(({ startSmartTurnWorker }) =>
  startSmartTurnWorker(parentPort, data, { loadModel, features: () => new Float32Array(80 * 800) }),
);
`;

describe("close() during the model load of a real worker thread", () => {
  const RUNS = [1, 2, 3];
  const threads: Worker[] = [];

  afterEach(async () => {
    // A thread is alive here only after a failed test.
    for (const thread of threads.splice(0)) await thread.terminate();
  });

  interface ThreadRun {
    readonly terminate: MockInstance<Worker["terminate"]>;
    readonly exitCodes: number[];
    readonly loadEnded: number;
    readonly released: number;
  }

  /** Starts a real worker thread, calls close() during its load of loadMs, and waits for the end of close(). */
  async function closeInLoad(loadMs: number, options: { readonly closeTimeoutMs?: number }): Promise<ThreadRun> {
    const shared = new SharedArrayBuffer(5 * Int32Array.BYTES_PER_ELEMENT);
    const state = new Int32Array(shared);
    const exitCodes: number[] = [];
    let terminate: MockInstance<Worker["terminate"]> | undefined;
    const host = new SmartTurnWorkerHost({
      modelPath,
      expected,
      env: {},
      ...options,
      createWorker: (data) => {
        // The data of the host is not at the top level of workerData, so the worker file does not start itself.
        const workerData = { workerFile: SMART_TURN_WORKER_FILE.href, data, loadMs, shared };
        const thread = new Worker(BLOCKED_LOAD_WORKER, { eval: true, workerData });
        threads.push(thread);
        thread.on("exit", (code) => exitCodes.push(code));
        terminate = vi.spyOn(thread, "terminate");
        return thread;
      },
    });
    const ready = errorOf(host.ready());
    await vi.waitFor(() => expect(Atomics.load(state, LOAD_STARTED)).toBe(1), { timeout: 15_000, interval: 5 });

    const closing = host.close();
    Atomics.store(state, CLOSE_CALLED, 1);
    Atomics.notify(state, CLOSE_CALLED);
    await closing;
    expectClosedError(await ready);
    expect(host.stats).toMatchObject({ workerStarts: 1, workerAlive: false });
    return {
      terminate: terminate!,
      exitCodes,
      loadEnded: Atomics.load(state, LOAD_ENDED),
      released: Atomics.load(state, RELEASED),
    };
  }

  it("a real worker thread: a close during a load of 300 ms waits for the end of the load (3 runs)", async () => {
    for (const run of RUNS) {
      // No option closeTimeoutMs: the close limit is the default of 2000 ms.
      const { terminate, exitCodes, loadEnded, released } = await closeInLoad(300, {});
      expect(terminate, `run ${run}`).toHaveBeenCalledTimes(0);
      expect({ run, exitCodes, loadEnded, released }).toEqual({ run, exitCodes: [0], loadEnded: 1, released: 1 });
    }
  }, 60_000);

  it("a real worker thread: a load that does not end before the close limit stops with terminate() (3 runs)", async () => {
    for (const run of RUNS) {
      const { terminate, exitCodes, loadEnded, released } = await closeInLoad(60_000, { closeTimeoutMs: 200 });
      expect(terminate, `run ${run}`).toHaveBeenCalledTimes(1);
      // terminate() gives the exit code 1. The thread stopped in its load.
      expect({ run, exitCodes, loadEnded, released }).toEqual({ run, exitCodes: [1], loadEnded: 0, released: 0 });
    }
  }, 60_000);
});
