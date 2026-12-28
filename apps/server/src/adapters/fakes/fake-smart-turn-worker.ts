// Fakes of the Smart Turn worker thread for keyless tests. They need no model file and no ONNX runtime.
//
// createFakeSmartTurnWorkers runs the real worker code (startSmartTurnWorker of smart-turn-worker.ts)
// in the test process, on fake ports. Each message goes to the other side with queueMicrotask, so a
// reply comes after the current call, as with a real worker thread. The real host
// (SmartTurnWorkerHost) can use createWorker of the result in place of a worker thread.
import type { SmartTurnWorkerHandle } from "../turn-detector/smart-turn-host.js";
import {
  type SmartTurnRunner,
  type SmartTurnWorkerData,
  type SmartTurnWorkerPort,
  type SmartTurnWorkerReply,
  type SmartTurnWorkerRequest,
  startSmartTurnWorker,
} from "../turn-detector/smart-turn-worker.js";

/** The default probability of fakeSmartTurnRunner. */
export const FAKE_SMART_TURN_PROBABILITY = 0.75;

export interface FakeSmartTurnRunnerOptions {
  /** The result of each run. Default: FAKE_SMART_TURN_PROBABILITY. */
  readonly probability?: number;
  /** Default: ["input_features"]. */
  readonly inputNames?: readonly string[];
  /** Default: ["logits"]. */
  readonly outputNames?: readonly string[];
  /** The run with this 1-based number rejects with an inference error. */
  readonly failAtRun?: number;
}

/** A SmartTurnRunner with counters for the tests. */
export interface FakeSmartTurnRunner extends SmartTurnRunner {
  /** The count of run calls. */
  readonly runs: number;
  /** The count of release calls. */
  readonly releases: number;
}

/** A model with no ONNX runtime: each run gives the same probability. */
export function fakeSmartTurnRunner(options: FakeSmartTurnRunnerOptions = {}): FakeSmartTurnRunner {
  const probability = options.probability ?? FAKE_SMART_TURN_PROBABILITY;
  let runs = 0;
  let releases = 0;
  return {
    inputNames: options.inputNames ?? ["input_features"],
    outputNames: options.outputNames ?? ["logits"],
    get runs(): number {
      return runs;
    },
    get releases(): number {
      return releases;
    },
    run(): Promise<number> {
      runs += 1;
      if (runs === options.failAtRun) {
        return Promise.reject(new Error(`fake Smart Turn inference failure at run ${runs}`));
      }
      return Promise.resolve(probability);
    },
    release(): Promise<void> {
      releases += 1;
      return Promise.resolve();
    },
  };
}

type HandleListener = (value: never) => void;

/** A fake worker handle. It runs startSmartTurnWorker on a fake port in the test process. */
export class FakeSmartTurnWorkerHandle implements SmartTurnWorkerHandle {
  /** The workerData of the start. */
  readonly data: SmartTurnWorkerData;
  /** Each message that the host posted, in sequence. */
  readonly posted: SmartTurnWorkerRequest[] = [];
  /** Each ref() and unref() call, in sequence. */
  readonly refLog: ("ref" | "unref")[] = [];
  /** The model paths that the worker loaded. */
  readonly loads: string[] = [];
  terminateCalls = 0;
  #exited = false;
  readonly #listeners = new Map<string, HandleListener[]>();
  #workerListener: ((message: SmartTurnWorkerRequest) => void) | null = null;
  readonly #beforeDeliver: (message: SmartTurnWorkerRequest) => boolean;

  constructor(
    data: SmartTurnWorkerData,
    worker: {
      readonly runner: SmartTurnRunner;
      readonly features: (samples: Int16Array) => Float32Array;
      /** The model load waits for this promise. Not set: the load ends at once. */
      readonly load?: () => Promise<void>;
      /** Gives false if the message must not get to the worker. */
      readonly beforeDeliver: (message: SmartTurnWorkerRequest) => boolean;
    },
  ) {
    this.data = data;
    this.#beforeDeliver = worker.beforeDeliver;
    const port: SmartTurnWorkerPort = {
      postMessage: (reply: SmartTurnWorkerReply) => {
        queueMicrotask(() => this.#emit("message", reply));
      },
      on: (_event, listener) => {
        this.#workerListener = listener;
      },
      close: () => {
        // A worker thread exits when its port closes and nothing else runs in it.
        queueMicrotask(() => this.emitExit(0));
      },
    };
    void startSmartTurnWorker(port, data, {
      loadModel: (modelPath) => {
        this.loads.push(modelPath);
        return worker.load === undefined
          ? Promise.resolve(worker.runner)
          : worker.load().then(() => worker.runner);
      },
      features: worker.features,
    });
  }

  /** True after the exit event. */
  get exited(): boolean {
    return this.#exited;
  }

  postMessage(message: SmartTurnWorkerRequest): void {
    this.posted.push(message);
    if (this.#exited || !this.#beforeDeliver(message)) {
      return;
    }
    queueMicrotask(() => {
      if (!this.#exited) this.#workerListener?.(message);
    });
  }

  on(event: "message", listener: (message: SmartTurnWorkerReply) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "exit", listener: (exitCode: number) => void): this;
  on(event: string, listener: HandleListener): this {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
    return this;
  }

  /** Emits the exit event 1 time, then resolves with the exit code 1. */
  terminate(): Promise<number> {
    this.terminateCalls += 1;
    this.emitExit(1);
    return Promise.resolve(1);
  }

  ref(): void {
    this.refLog.push("ref");
  }

  unref(): void {
    this.refLog.push("unref");
  }

  /** The worker stops: the exit event with the code. A second call does nothing. */
  emitExit(code: number): void {
    if (this.#exited) {
      return;
    }
    this.#exited = true;
    this.#emit("exit", code);
  }

  /** An uncaught error of the worker: the error event, then the exit event with the code 1, as in Node.js. */
  emitError(error: Error): void {
    if (this.#exited) {
      return;
    }
    this.#emit("error", error);
    this.emitExit(1);
  }

  #emit(event: string, value: unknown): void {
    if (event === "message" && this.#exited) {
      return;
    }
    for (const listener of this.#listeners.get(event) ?? []) {
      (listener as (value: unknown) => void)(value);
    }
  }
}

export interface FakeSmartTurnWorkersOptions {
  /** The model of each worker. Default: fakeSmartTurnRunner(). */
  readonly runner?: SmartTurnRunner;
  /** The audio preparation. Default: 80 * 800 zeros, with no feature work. */
  readonly features?: (samples: Int16Array) => Float32Array;
  /** The score request with this 1-based number (counted over all workers) stops its worker with the exit code 1. */
  readonly exitAtRun?: number;
  /**
   * The model load of each worker waits for this promise. The argument is the 1-based number of the
   * worker of this createFakeSmartTurnWorkers call. A promise that never settles is a worker that never
   * loads. A rejection gives the load_error reply of the real worker code. Default: the load ends at once.
   */
  readonly load?: (worker: number) => Promise<void>;
}

export interface FakeSmartTurnWorkers {
  readonly createWorker: (data: SmartTurnWorkerData) => FakeSmartTurnWorkerHandle;
  /** Each worker that createWorker started, in sequence. */
  readonly handles: FakeSmartTurnWorkerHandle[];
}

/** A createWorker option for SmartTurnWorkerHost that runs the real worker code on fake ports. */
export function createFakeSmartTurnWorkers(options: FakeSmartTurnWorkersOptions = {}): FakeSmartTurnWorkers {
  const runner = options.runner ?? fakeSmartTurnRunner();
  const features = options.features ?? (() => new Float32Array(80 * 800));
  const load = options.load;
  const handles: FakeSmartTurnWorkerHandle[] = [];
  let scoreRequests = 0;
  const createWorker = (data: SmartTurnWorkerData): FakeSmartTurnWorkerHandle => {
    const workerNumber = handles.length + 1;
    const handle: FakeSmartTurnWorkerHandle = new FakeSmartTurnWorkerHandle(data, {
      runner,
      features,
      ...(load !== undefined ? { load: () => load(workerNumber) } : {}),
      beforeDeliver: (message) => {
        if (message.type !== "score") {
          return true;
        }
        scoreRequests += 1;
        if (scoreRequests === options.exitAtRun) {
          queueMicrotask(() => handle.emitExit(1));
          return false;
        }
        return true;
      },
    });
    handles.push(handle);
    return handle;
  };
  return { createWorker, handles };
}
