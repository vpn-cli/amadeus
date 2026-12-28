// The host of the Smart Turn worker thread, on the main thread.
//
// - The process has 1 worker for Smart Turn. It starts at the first ready(), not at the server start.
// - Before the first start, the host examines the size and the SHA-256 of the model file 1 time.
//   It keeps the result: a failed check rejects each later ready() with the same error.
// - The queue is FIFO with 1 run at a time. Each owner (a session) has a maximum of 1 queued request.
// - An abort rejects a request at once. A queued request leaves the queue. A running request is
//   detached: onnxruntime-node cannot stop a started run, so the next request waits for its end.
// - A stop of the worker (an exit or an error event) rejects only the running request. If requests are
//   queued, the host starts a new worker at once, and they run there in their sequence. With no queued
//   request, the next ready() or score() starts the new worker.
// - A restart is each worker start after the first one, also a start that fails. The host does a maximum
//   of 3 restarts in 60 s. At the limit, a stop also rejects the queued requests, and ready() and score()
//   reject until the oldest of the 3 restarts is 60 s old.
// - If a worker cannot start, the ready() and score() calls that wait at the same time share the error of
//   this 1 start. Thus a burst of calls counts as 1 start.
// - A load error of the model is not a stop: it rejects each request, and the host starts no worker again.
// - The worker is ref'd while it loads the model or runs a request, and unref'd when it is idle.
//   Thus an idle worker does not keep the process alive.
// - close() posts shutdown, waits for the exit, and calls terminate() only after closeTimeoutMs.
//   (silero-pool.ts: a terminate() during an inference stopped the Node.js process.)
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { AdapterError } from "../types.js";
import { disableOrtTelemetry } from "../vad/ort-telemetry.js";
import { turnDetectorAbortError, turnDetectorError } from "./errors.js";
import { SMART_TURN_DOWNLOAD_COMMAND, SMART_TURN_MODEL_BYTES, SMART_TURN_MODEL_SHA256 } from "./smart-turn-files.js";
import type { SmartTurnWorkerData, SmartTurnWorkerReply, SmartTurnWorkerRequest } from "./smart-turn-worker.js";

/** The worker file. It is next to this file and has no static value import of a relative module. */
export const SMART_TURN_WORKER_FILE: URL = new URL("./smart-turn-worker.ts", import.meta.url);

/** The time that close() waits for the exit of the worker before it calls terminate(), in ms. */
export const DEFAULT_SMART_TURN_CLOSE_TIMEOUT_MS = 2000;

/** The maximum count of worker restarts in SMART_TURN_RESTART_WINDOW_MS. */
export const SMART_TURN_MAX_RESTARTS = 3;

/** The time that a worker restart counts for the restart limit, in ms. */
export const SMART_TURN_RESTART_WINDOW_MS = 60_000;

/** The part of a Worker of node:worker_threads that the host uses. A node Worker fits it with no wrapper. */
export interface SmartTurnWorkerHandle {
  postMessage(message: SmartTurnWorkerRequest, transfer?: readonly ArrayBuffer[]): void;
  on(event: "message", listener: (message: SmartTurnWorkerReply) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (exitCode: number) => void): unknown;
  terminate(): Promise<number>;
  ref(): void;
  unref(): void;
}

/** Starts the Smart Turn worker thread. The default of the option createWorker. */
export function createSmartTurnWorker(data: SmartTurnWorkerData): SmartTurnWorkerHandle {
  return new Worker(SMART_TURN_WORKER_FILE, { workerData: data });
}

/** The expected size in bytes and the expected SHA-256 (hex) of the model file. */
export interface SmartTurnModelExpected {
  readonly bytes: number;
  readonly sha256: string;
}

const PINNED: SmartTurnModelExpected = { bytes: SMART_TURN_MODEL_BYTES, sha256: SMART_TURN_MODEL_SHA256 };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256OfFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Examines the size and the SHA-256 of the model file. It rejects with turnDetectorError
 * (stage vad, code turn_detector_error) for an absent file, a wrong size or a wrong SHA-256.
 */
export async function verifySmartTurnModelFile(
  modelPath: string,
  expected: SmartTurnModelExpected = PINNED,
): Promise<void> {
  let bytes: number;
  try {
    bytes = (await stat(modelPath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw turnDetectorError(
        `The Smart Turn model file is absent: ${modelPath}. Download it with "${SMART_TURN_DOWNLOAD_COMMAND}" from the repo root.`,
        error,
      );
    }
    throw turnDetectorError(`The Smart Turn model file ${modelPath} cannot be read: ${messageOf(error)}`, error);
  }
  if (bytes !== expected.bytes) {
    throw turnDetectorError(`The Smart Turn model file ${modelPath} has ${bytes} bytes, not ${expected.bytes} bytes.`);
  }
  let sha256: string;
  try {
    sha256 = await sha256OfFile(modelPath);
  } catch (error) {
    throw turnDetectorError(`The Smart Turn model file ${modelPath} cannot be read: ${messageOf(error)}`, error);
  }
  if (sha256 !== expected.sha256) {
    throw turnDetectorError(`The Smart Turn model file ${modelPath} has the SHA-256 ${sha256}, not ${expected.sha256}.`);
  }
}

export interface SmartTurnScoreResult {
  /** Element 0 of the output logits. */
  readonly probability: number;
  /** The time of the audio preparation in the worker, in ms. */
  readonly preparationMs: number;
  /** The time of session.run in the worker, in ms. */
  readonly inferenceMs: number;
}

/** The part of the host that the adapter uses. */
export interface SmartTurnScoreHost {
  ready(): Promise<void>;
  score(owner: object, samples: Int16Array, signal: AbortSignal): Promise<SmartTurnScoreResult>;
}

export interface SmartTurnHostStats {
  /** The count of checks of the model file: 0 or 1. */
  readonly verifications: number;
  readonly workerStarts: number;
  readonly workerAlive: boolean;
  /** The requests that wait in the queue. The running request is not counted. */
  readonly queued: number;
  readonly running: boolean;
}

export interface SmartTurnWorkerHostOptions {
  /** The absolute path of the model file. */
  readonly modelPath: string;
  /** Default: the pins of smart-turn-files.ts. */
  readonly expected?: SmartTurnModelExpected;
  /** Default: createSmartTurnWorker. */
  readonly createWorker?: (data: SmartTurnWorkerData) => SmartTurnWorkerHandle;
  /** Default: DEFAULT_SMART_TURN_CLOSE_TIMEOUT_MS. */
  readonly closeTimeoutMs?: number;
  /** The environment that gets ORT_DISABLE_TELEMETRY before each worker start. Default: process.env. */
  readonly env?: Record<string, string | undefined>;
  /** The clock of the restart limit, in ms. Default: performance.now(). */
  readonly now?: () => number;
}

interface ScoreRequest {
  readonly requestId: number;
  readonly owner: object;
  readonly samples: Int16Array;
  readonly signal: AbortSignal;
  readonly resolve: (result: SmartTurnScoreResult) => void;
  readonly reject: (error: AdapterError) => void;
  readonly onAbort: () => void;
  settled: boolean;
}

interface WorkerState {
  readonly handle: SmartTurnWorkerHandle;
  readonly ready: Promise<void>;
  readonly resolveReady: () => void;
  readonly rejectReady: (error: AdapterError) => void;
  readonly exited: Promise<void>;
  readonly markExited: () => void;
  loaded: boolean;
  dead: boolean;
  refd: boolean;
}

interface RunningRequest {
  readonly request: ScoreRequest;
  readonly worker: WorkerState;
}

/** The host of the 1 Smart Turn worker thread of the process. */
export class SmartTurnWorkerHost implements SmartTurnScoreHost {
  readonly modelPath: string;
  readonly #expected: SmartTurnModelExpected;
  readonly #createWorker: (data: SmartTurnWorkerData) => SmartTurnWorkerHandle;
  readonly #closeTimeoutMs: number;
  readonly #env: Record<string, string | undefined>;
  readonly #now: () => number;

  #verification: Promise<void> | null = null;
  #verifications = 0;
  #workerStarts = 0;
  #firstStartDone = false;
  /** The times of the restarts that can count for the limit, oldest first. */
  #restarts: number[] = [];
  /** The error of a failed worker start, only until the end of the present turn of the event loop. */
  #startError: AdapterError | null = null;
  #loadError: AdapterError | null = null;
  #worker: WorkerState | null = null;
  #queue: ScoreRequest[] = [];
  #running: RunningRequest | null = null;
  #nextRequestId = 1;
  #closed = false;
  #closing: Promise<void> | null = null;

  /** The constructor does no I/O and starts no worker. */
  constructor(options: SmartTurnWorkerHostOptions) {
    this.modelPath = options.modelPath;
    this.#expected = options.expected ?? PINNED;
    this.#createWorker = options.createWorker ?? createSmartTurnWorker;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_SMART_TURN_CLOSE_TIMEOUT_MS;
    this.#env = options.env ?? process.env;
    this.#now = options.now ?? (() => performance.now());
  }

  /** True if a file is at modelPath. It does not examine the size or the SHA-256. */
  modelFileExists(): boolean {
    return existsSync(this.modelPath);
  }

  get stats(): SmartTurnHostStats {
    return {
      verifications: this.#verifications,
      workerStarts: this.#workerStarts,
      workerAlive: this.#worker !== null,
      queued: this.#queue.length,
      running: this.#running !== null,
    };
  }

  /**
   * Resolves when the worker has loaded the model. The first call examines the model file and
   * starts the worker. If the worker stopped and no new worker runs, the next call starts one. A call
   * that waits for the load of a worker that stops rejects with the error of the stop. At the restart
   * limit, a call rejects and starts no worker.
   */
  async ready(): Promise<void> {
    if (this.#closed) {
      throw this.#closedError();
    }
    if (this.#verification === null) {
      this.#verifications += 1;
      this.#verification = verifySmartTurnModelFile(this.modelPath, this.#expected);
    }
    await this.#verification;
    if (this.#closed) {
      throw this.#closedError();
    }
    if (this.#loadError !== null) {
      throw this.#loadError;
    }
    if (this.#worker === null && this.#startError !== null) {
      throw this.#startError;
    }
    if (this.#worker === null && !this.#takeStart()) {
      throw turnDetectorError(
        `The Smart Turn worker had ${SMART_TURN_MAX_RESTARTS} restarts in ${SMART_TURN_RESTART_WINDOW_MS / 1000} s. The host starts no new worker now.`,
      );
    }
    const worker = this.#worker ?? this.#startWorker();
    await worker.ready;
  }

  /**
   * Scores a copy of the samples in the worker. A newer request of the same owner replaces its
   * queued request, which rejects with the code aborted. An abort of the signal rejects at once.
   * A queued request stays over a stop of the worker, up to the restart limit.
   */
  score(owner: object, samples: Int16Array, signal: AbortSignal): Promise<SmartTurnScoreResult> {
    if (signal.aborted) {
      return Promise.reject(turnDetectorAbortError(signal));
    }
    if (this.#closed) {
      return Promise.reject(this.#closedError());
    }
    return new Promise<SmartTurnScoreResult>((resolve, reject) => {
      const request: ScoreRequest = {
        requestId: this.#nextRequestId,
        owner,
        samples: samples.slice(),
        signal,
        resolve: (result) => {
          if (this.#settle(request)) resolve(result);
        },
        reject: (error) => {
          if (this.#settle(request)) reject(error);
        },
        onAbort: () => {
          const index = this.#queue.indexOf(request);
          if (index >= 0) {
            this.#queue.splice(index, 1);
          }
          request.reject(turnDetectorAbortError(signal));
        },
        settled: false,
      };
      this.#nextRequestId += 1;
      signal.addEventListener("abort", request.onAbort, { once: true });

      const older = this.#queue.findIndex((queued) => queued.owner === owner);
      if (older >= 0) {
        const replaced = this.#queue[older] as ScoreRequest;
        this.#queue[older] = request;
        replaced.reject(turnDetectorAbortError(replaced.signal));
      } else {
        this.#queue.push(request);
      }
      this.ready().then(
        () => this.#pump(),
        (error: unknown) => {
          // The worker that ready() waited for stopped, and a new worker is there. It runs this request.
          if (this.#worker !== null) {
            return;
          }
          const index = this.#queue.indexOf(request);
          if (index >= 0) {
            this.#queue.splice(index, 1);
          }
          request.reject(error as AdapterError);
        },
      );
    });
  }

  /**
   * Rejects the running and the queued requests, then stops the worker, also a new worker that loads the
   * model. After close, ready() and score() reject with turn_detector_error, and no worker starts: the
   * queue stays empty, so a stop of the worker gives no restart. It is idempotent.
   */
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#closed = true;
    const error = this.#closedError();
    this.#rejectQueue(error);
    this.#running?.request.reject(error);
    this.#running = null;
    const worker = this.#worker;
    if (worker === null) {
      return;
    }
    worker.rejectReady(error);
    worker.handle.postMessage({ type: "shutdown" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), this.#closeTimeoutMs);
    });
    const timedOut = await Promise.race([worker.exited.then(() => false), timeout]);
    clearTimeout(timer);
    if (timedOut) {
      await worker.handle.terminate();
      await worker.exited;
    }
  }

  #closedError(): AdapterError {
    return turnDetectorError("The Smart Turn host is closed.");
  }

  /** Marks a request as settled. Gives false if it was already settled. */
  #settle(request: ScoreRequest): boolean {
    if (request.settled) {
      return false;
    }
    request.settled = true;
    request.signal.removeEventListener("abort", request.onAbort);
    return true;
  }

  #rejectQueue(error: AdapterError): void {
    for (const request of this.#queue.splice(0)) {
      request.reject(error);
    }
  }

  /**
   * Call it before each #startWorker. It records the time of a restart. It gives false if the restart
   * limit is full: then the host must not start a worker. The first start is not a restart.
   */
  #takeStart(): boolean {
    if (!this.#firstStartDone) {
      this.#firstStartDone = true;
      return true;
    }
    const now = this.#now();
    this.#restarts = this.#restarts.filter((restart) => now - restart < SMART_TURN_RESTART_WINDOW_MS);
    if (this.#restarts.length >= SMART_TURN_MAX_RESTARTS) {
      return false;
    }
    this.#restarts.push(now);
    return true;
  }

  /** Starts a worker. If createWorker throws, it rejects the queued requests and throws turn_detector_error. */
  #startWorker(): WorkerState {
    disableOrtTelemetry(this.#env);
    let handle: SmartTurnWorkerHandle;
    try {
      handle = this.#createWorker({ kind: "smart-turn-worker", modelPath: this.modelPath });
    } catch (cause) {
      const error = turnDetectorError(`The Smart Turn worker did not start: ${messageOf(cause)}`, cause);
      // Calls that wait together share this failure. If each one tried again, 1 burst would use all restarts.
      this.#startError = error;
      setImmediate(() => {
        this.#startError = null;
      });
      this.#rejectQueue(error);
      throw error;
    }
    this.#workerStarts += 1;
    let resolveReady!: () => void;
    let rejectReady!: (error: AdapterError) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // A ready() call can come after the failure. Each caller gets the rejection from its own await.
    ready.catch(() => undefined);
    let markExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      markExited = resolve;
    });
    const worker: WorkerState = {
      handle,
      ready,
      resolveReady,
      rejectReady,
      exited,
      markExited,
      loaded: false,
      dead: false,
      refd: true,
    };
    this.#worker = worker;
    handle.on("message", (message) => this.#onMessage(worker, message));
    handle.on("error", (error) => {
      this.#failWorker(worker, turnDetectorError(`The Smart Turn worker failed: ${error.message}`, error));
    });
    handle.on("exit", (exitCode) => {
      this.#failWorker(worker, turnDetectorError(`The Smart Turn worker stopped with the exit code ${exitCode}.`));
      worker.markExited();
    });
    // The worker is ref'd while it loads the model.
    handle.ref();
    return worker;
  }

  #onMessage(worker: WorkerState, message: SmartTurnWorkerReply): void {
    if (worker.dead) {
      return;
    }
    switch (message.type) {
      case "ready":
        worker.loaded = true;
        worker.resolveReady();
        this.#pump();
        return;
      case "load_error":
        this.#loadError = turnDetectorError(message.message);
        this.#failWorker(worker, this.#loadError);
        return;
      case "result":
      case "error": {
        const running = this.#running;
        if (running === null || running.worker !== worker || running.request.requestId !== message.requestId) {
          return;
        }
        this.#running = null;
        if (message.type === "result") {
          running.request.resolve({
            probability: message.probability,
            preparationMs: message.preparationMs,
            inferenceMs: message.inferenceMs,
          });
        } else {
          running.request.reject(turnDetectorError(`The Smart Turn inference failed: ${message.message}`));
        }
        this.#pump();
        return;
      }
    }
  }

  /**
   * The worker cannot run more requests: an exit, an error event or a load error. It rejects the running
   * request. For the queued requests, it starts a new worker, or it rejects them after a load error and at
   * the restart limit. The exit event after an error event does nothing: the worker is dead.
   */
  #failWorker(worker: WorkerState, error: AdapterError): void {
    if (worker.dead) {
      return;
    }
    worker.dead = true;
    if (this.#worker === worker) {
      this.#worker = null;
    }
    worker.rejectReady(error);
    if (this.#running?.worker === worker) {
      this.#running.request.reject(error);
      this.#running = null;
    }
    if (this.#queue.length === 0) {
      return;
    }
    if (this.#loadError !== null || !this.#takeStart()) {
      this.#rejectQueue(error);
      return;
    }
    try {
      this.#startWorker();
    } catch {
      // #startWorker rejected the queued requests. The event callback of the worker must not throw.
    }
  }

  /** Posts the next queued request when the worker is loaded and idle. Then sets ref or unref. */
  #pump(): void {
    const worker = this.#worker;
    let request = worker?.loaded === true && this.#running === null ? this.#queue.shift() : undefined;
    while (worker !== null && request !== undefined) {
      const next = request;
      this.#running = { request: next, worker };
      request = undefined;
      try {
        worker.handle.postMessage({ type: "score", requestId: next.requestId, samples: next.samples }, [
          next.samples.buffer as ArrayBuffer,
        ]);
      } catch (error) {
        this.#running = null;
        next.reject(turnDetectorError(`The Smart Turn request was not sent: ${messageOf(error)}`, error));
        request = this.#queue.shift();
      }
    }
    if (worker !== null) this.#setRef(worker);
  }

  /** ref() while the worker loads or runs a request, unref() when it is idle. */
  #setRef(worker: WorkerState): void {
    const busy = !worker.loaded || this.#running !== null;
    if (busy !== worker.refd) {
      worker.refd = busy;
      if (busy) {
        worker.handle.ref();
      } else {
        worker.handle.unref();
      }
    }
  }
}
