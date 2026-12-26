import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  AdapterError,
  type VadAdapter,
  type VadSegmenter,
  type VadSegmenterAdapter,
  type VadSession,
} from "../types.js";
import { disableOrtTelemetry } from "./ort-telemetry.js";
import {
  DEFAULT_SILERO_MODEL_PATH,
  SILERO_WINDOW_SAMPLES,
  SileroVadSegmenter,
} from "./silero.js";
import type {
  SileroWorkerData,
  SileroWorkerReply,
  SileroWorkerRequest,
} from "./silero-worker.js";

/** The worker file. It is next to this file and has no relative import (see silero-worker.ts). */
export const SILERO_WORKER_FILE = fileURLToPath(new URL("./silero-worker.ts", import.meta.url));
export const MAX_SILERO_WORKERS = 16;
export const DEFAULT_POOL_CLOSE_TIMEOUT_MS = 2000;

/** The part of a Worker of node:worker_threads that the pool uses. Tests can give a fake handle. */
export interface SileroWorkerHandle {
  readonly threadId: number;
  postMessage(message: SileroWorkerRequest, transfer?: readonly ArrayBuffer[]): void;
  on(event: "message", listener: (message: SileroWorkerReply) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (exitCode: number) => void): unknown;
  terminate(): Promise<number>;
}

export interface SileroWorkerPoolOptions {
  /** The number of worker threads, an integer from 1 to MAX_SILERO_WORKERS. */
  readonly size: number;
  readonly modelPath?: string;
  readonly createWorker?: (file: string, data: SileroWorkerData) => SileroWorkerHandle;
  /** The time that close() waits for the exit of a worker before it calls terminate(). */
  readonly closeTimeoutMs?: number;
}

export interface SileroWorkerStats {
  readonly index: number;
  /** A worker of the slot runs and has sent ready. */
  readonly alive: boolean;
  /** The open sessions of the slot in the main thread. */
  readonly openSessions: number;
  /** The session states that the worker holds, or null if alive is false. */
  readonly workerSessions: number | null;
}

/** Starts a Silero worker thread. The default of the option createWorker. */
export function createSileroWorker(file: string, data: SileroWorkerData): Worker {
  return new Worker(file, { workerData: data });
}

function openFailed(message: string, cause?: unknown): AdapterError {
  return new AdapterError({
    stage: "vad",
    code: "vad_open_failed",
    message,
    retryable: false,
    cause,
  });
}

function workerStopped(index: number): AdapterError {
  return new AdapterError({
    stage: "vad",
    code: "vad_error",
    message: `The Silero worker of slot ${index} stopped`,
    retryable: false,
  });
}

interface PendingInfer {
  readonly resolve: (probability: number) => void;
  readonly reject: (error: AdapterError) => void;
}

/** The shared state of a pool, which its sessions read. */
interface PoolState {
  closing: boolean;
  nextRequestId: number;
  nextSessionId: number;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: AdapterError) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: AdapterError) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** One worker thread of a slot. A slot gets a new WorkerEntry when its worker stopped. */
class WorkerEntry {
  readonly index: number;
  readonly handle: SileroWorkerHandle;
  readonly sessions = new Set<PoolVadSession>();
  readonly pending = new Map<number, PendingInfer>();
  readonly statsWaiters = new Map<number, (sessions: number | null) => void>();
  /** Resolves when the worker has sent ready. Rejects with vad_open_failed if it stops before. */
  readonly started = deferred<void>();
  /** Resolves when the worker has emitted exit. */
  readonly exited = deferred<void>();
  ready = false;
  stopped = false;

  constructor(index: number, handle: SileroWorkerHandle) {
    this.index = index;
    this.handle = handle;
  }
}

/**
 * A session of the pool. Its model state is in the worker of its slot.
 * The session is open from open() until its close() or the stop of its worker.
 */
class PoolVadSession implements VadSession {
  readonly #pool: PoolState;
  readonly #entry: WorkerEntry;
  readonly #id: number;
  readonly #inFlight = new Set<Promise<number>>();
  #closed = false;
  #stopped = false;

  constructor(pool: PoolState, entry: WorkerEntry, id: number) {
    this.#pool = pool;
    this.#entry = entry;
    this.#id = id;
  }

  /** The worker of the session stopped. Later requests reject with vad_error. */
  markStopped(): void {
    this.#stopped = true;
  }

  probability(window512: Float32Array): Promise<number> {
    if (this.#closed) {
      return Promise.resolve(0);
    }
    if (window512.length !== SILERO_WINDOW_SAMPLES) {
      return Promise.reject(
        new AdapterError({
          stage: "vad",
          code: "vad_invalid_window",
          message: `Expected ${SILERO_WINDOW_SAMPLES} samples, got ${window512.length}`,
          retryable: false,
        }),
      );
    }
    const entry = this.#entry;
    if (this.#stopped || entry.stopped || this.#pool.closing) {
      return Promise.reject(workerStopped(entry.index));
    }

    const requestId = this.#pool.nextRequestId;
    this.#pool.nextRequestId += 1;
    const window = window512.slice();
    const request = new Promise<number>((resolve, reject) => {
      entry.pending.set(requestId, { resolve, reject });
    });
    const settled = (): void => {
      this.#inFlight.delete(request);
    };
    this.#inFlight.add(request);
    void request.then(settled, settled);
    entry.handle.postMessage(
      { type: "infer", requestId, sessionId: this.#id, window },
      [window.buffer],
    );
    return request;
  }

  reset(): void {
    if (!this.#closed && !this.#stopped && !this.#entry.stopped) {
      this.#entry.handle.postMessage({ type: "reset", sessionId: this.#id });
    }
  }

  async close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#entry.sessions.delete(this);
      if (!this.#stopped && !this.#entry.stopped) {
        this.#entry.handle.postMessage({ type: "close", sessionId: this.#id });
      }
    }
    await Promise.allSettled([...this.#inFlight]);
  }
}

/**
 * Silero VAD inference in a pool of worker threads. Each session has its state in one worker.
 * The constructor starts no thread: ready() or open() starts them.
 */
export class SileroWorkerPool implements VadAdapter {
  readonly name = "silero-vad";
  readonly size: number;
  readonly #modelPath: string;
  readonly #createWorker: (file: string, data: SileroWorkerData) => SileroWorkerHandle;
  readonly #closeTimeoutMs: number;
  readonly #slots: Array<WorkerEntry | null>;
  /** Each worker that has not emitted exit. */
  readonly #running = new Set<WorkerEntry>();
  readonly #state: PoolState = { closing: false, nextRequestId: 1, nextSessionId: 1 };
  #closePromise: Promise<void> | null = null;

  constructor(options: SileroWorkerPoolOptions) {
    if (!Number.isInteger(options.size) || options.size < 1 || options.size > MAX_SILERO_WORKERS) {
      throw new RangeError(
        `The Silero worker pool size must be an integer from 1 to ${MAX_SILERO_WORKERS}, got ${options.size}`,
      );
    }
    // On the main thread, before a worker starts: a worker gets a copy of process.env,
    // and a value that only the worker sets has no effect (see ort-telemetry.ts).
    disableOrtTelemetry();
    this.size = options.size;
    this.#modelPath = options.modelPath ?? DEFAULT_SILERO_MODEL_PATH;
    this.#createWorker = options.createWorker ?? createSileroWorker;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_POOL_CLOSE_TIMEOUT_MS;
    this.#slots = new Array<WorkerEntry | null>(this.size).fill(null);
  }

  /** Starts a worker for each slot that has none, and waits until each worker has sent ready. */
  async ready(): Promise<void> {
    if (this.#state.closing) {
      throw openFailed("The Silero worker pool is closed");
    }
    const starts: Promise<void>[] = [];
    for (let index = 0; index < this.size; index += 1) {
      starts.push(this.#start(index));
    }
    await Promise.all(starts);
  }

  async open(): Promise<VadSession> {
    await this.ready();
    if (this.#state.closing) {
      throw openFailed("The Silero worker pool is closed");
    }
    let chosen: WorkerEntry | null = null;
    for (const entry of this.#slots) {
      if (entry !== null && entry.ready && (chosen === null || entry.sessions.size < chosen.sessions.size)) {
        chosen = entry;
      }
    }
    if (chosen === null) {
      throw openFailed("No Silero worker of the pool runs");
    }
    const session = new PoolVadSession(this.#state, chosen, this.#state.nextSessionId);
    this.#state.nextSessionId += 1;
    chosen.sessions.add(session);
    return session;
  }

  /** One entry for each slot, in index sequence. It starts no worker. */
  async stats(): Promise<readonly SileroWorkerStats[]> {
    return Promise.all(
      this.#slots.map(async (entry, index): Promise<SileroWorkerStats> => {
        const alive = entry !== null && entry.ready && !entry.stopped;
        return {
          index,
          alive,
          openSessions: entry === null ? 0 : entry.sessions.size,
          workerSessions: alive ? await this.#workerSessions(entry) : null,
        };
      }),
    );
  }

  // Do not stop a worker with terminate() while it runs an inference.
  // Prototype of 2026-12-25 (Windows, Node.js v24.24.0, onnxruntime-node 1.31.1):
  // - worker.terminate() during an inference stopped the Node.js process in 1 of 1 tries.
  // - process.exit() of the main thread during an inference of a worker gave a crash exit code in 1 of 2 tries.
  // - A worker with unref() that ran an inference at the end of the main thread gave a crash exit code in 1 of 2 tries.
  // - The shutdown message stopped the worker in 10 of 10 tries, and the process continued.
  close(): Promise<void> {
    if (this.#closePromise === null) {
      this.#state.closing = true;
      this.#closePromise = Promise.all(
        [...this.#running].map((entry) => this.#shutdown(entry)),
      ).then(() => undefined);
    }
    return this.#closePromise;
  }

  #start(index: number): Promise<void> {
    const current = this.#slots[index];
    if (current !== null && current !== undefined) {
      return current.started.promise;
    }
    let handle: SileroWorkerHandle;
    try {
      handle = this.#createWorker(SILERO_WORKER_FILE, {
        kind: "silero-vad-worker",
        modelPath: this.#modelPath,
      });
    } catch (err) {
      return Promise.reject(
        openFailed(`The Silero worker of slot ${index} did not start: ${String(err)}`, err),
      );
    }
    const entry = new WorkerEntry(index, handle);
    this.#slots[index] = entry;
    this.#running.add(entry);
    handle.on("message", (message) => {
      this.#onMessage(entry, message);
    });
    // Without a listener, the error of a worker is thrown in the main thread.
    handle.on("error", (error) => {
      this.#stop(entry, `failed: ${error.message}`, error);
    });
    handle.on("exit", (exitCode) => {
      this.#running.delete(entry);
      this.#stop(entry, `exited with code ${exitCode}`);
      entry.exited.resolve();
    });
    return entry.started.promise;
  }

  #onMessage(entry: WorkerEntry, message: SileroWorkerReply): void {
    switch (message.type) {
      case "ready":
        if (!entry.stopped) {
          entry.ready = true;
          entry.started.resolve();
        }
        return;
      case "result": {
        const pending = entry.pending.get(message.requestId);
        entry.pending.delete(message.requestId);
        pending?.resolve(message.probability);
        return;
      }
      case "error": {
        const pending = entry.pending.get(message.requestId);
        entry.pending.delete(message.requestId);
        pending?.reject(
          new AdapterError({
            stage: "vad",
            code: message.code,
            message: message.message,
            retryable: message.code === "vad_inference_error",
          }),
        );
        return;
      }
      case "stats": {
        const waiter = entry.statsWaiters.get(message.requestId);
        entry.statsWaiters.delete(message.requestId);
        waiter?.(message.sessions);
        return;
      }
    }
  }

  /** The worker of the entry stopped. Each request and session of the worker ends. Idempotent. */
  #stop(entry: WorkerEntry, reason: string, cause?: unknown): void {
    if (entry.stopped) {
      return;
    }
    entry.stopped = true;
    if (this.#slots[entry.index] === entry) {
      this.#slots[entry.index] = null;
    }
    if (!entry.ready) {
      entry.started.reject(openFailed(`The Silero worker of slot ${entry.index} ${reason} before ready`, cause));
    }
    const error = workerStopped(entry.index);
    for (const pending of entry.pending.values()) {
      pending.reject(error);
    }
    entry.pending.clear();
    for (const waiter of entry.statsWaiters.values()) {
      waiter(null);
    }
    entry.statsWaiters.clear();
    for (const session of entry.sessions) {
      session.markStopped();
    }
    entry.sessions.clear();
  }

  #workerSessions(entry: WorkerEntry): Promise<number | null> {
    const requestId = this.#state.nextRequestId;
    this.#state.nextRequestId += 1;
    const reply = new Promise<number | null>((resolve) => {
      entry.statsWaiters.set(requestId, resolve);
    });
    entry.handle.postMessage({ type: "stats", requestId });
    return reply;
  }

  /** Posts shutdown and waits for the exit. terminate() only if the worker does not exit in time. */
  async #shutdown(entry: WorkerEntry): Promise<void> {
    if (!entry.stopped) {
      entry.handle.postMessage({ type: "shutdown" });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(resolve, this.#closeTimeoutMs, true);
    });
    const late = await Promise.race([entry.exited.promise.then(() => false), timedOut]);
    clearTimeout(timer);
    if (late) {
      try {
        await entry.handle.terminate();
      } finally {
        this.#running.delete(entry);
        this.#stop(entry, "did not exit after the shutdown message");
      }
    }
  }
}

/** VadSegmenterAdapter with the Silero inference in a SileroWorkerPool. */
export class SileroPoolVadSegmenterAdapter implements VadSegmenterAdapter {
  readonly name = "silero-vad";
  readonly #pool: SileroWorkerPool;

  constructor(pool: SileroWorkerPool) {
    this.#pool = pool;
  }

  async open(): Promise<VadSegmenter> {
    return new SileroVadSegmenter(await this.#pool.open());
  }
}
