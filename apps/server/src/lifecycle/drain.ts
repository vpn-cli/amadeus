import type { ServerJsonEvent } from "@amadeus/protocol";
import { WebSocket } from "ws";
import type { Clock } from "../runtime/clock.js";
import type { TimerScheduler } from "../runtime/timers.js";

export const SHUTDOWN_CLOSE_CODE = 1001;
export const SHUTDOWN_CLOSE_REASON = "server_shutdown";
export const DEFAULT_FORCE_CLOSE_GRACE_MS = 2_000;

/**
 * The last JSON event that a call gets before the drain closes its socket.
 * It is a plain protocol `error` event, so the web client shows it as
 * `server_shutdown: <message>` with no contract change.
 */
export const SHUTDOWN_NOTICE: ServerJsonEvent = Object.freeze({
  type: "error",
  code: SHUTDOWN_CLOSE_REASON,
  stage: "session",
  message: "The server is restarting. Start a new call.",
  recoverable: false,
});

/**
 * The part of a `ws` WebSocket that the drainer uses. Tests pass a fake.
 */
export interface DrainableSocket {
  readonly readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  once(event: "close", listener: () => void): unknown;
}

/**
 * `idle`: all sockets closed before the drain limit.
 * `deadline`: the drain limit closed the sockets.
 * `forced`: `forceNow()` closed the sockets before the limit.
 */
export type DrainOutcome = "idle" | "deadline" | "forced";

export interface DrainResult {
  readonly outcome: DrainOutcome;
  readonly waitedMs: number;
  readonly closedByServer: number;
  readonly terminated: number;
  readonly unclosed: number;
}

export interface ConnectionDrainerOptions {
  readonly scheduler: Pick<TimerScheduler, "schedule">;
  readonly clock: Pick<Clock, "now">;
  readonly forceCloseGraceMs?: number;
}

/**
 * serving: no drain yet.
 * waiting: drain started, open calls continue until the limit.
 * closing: notice and close(1001) sent, waiting one grace period.
 * terminating: terminate() called, waiting one more grace period.
 * done: the drain promise resolved.
 */
type DrainPhase = "serving" | "waiting" | "closing" | "terminating" | "done";

/**
 * Tracks the open /ws/voice sockets and drains them on shutdown.
 *
 * The drain waits for the open calls up to a limit. At the limit it sends
 * SHUTDOWN_NOTICE and closes each socket with 1001 `server_shutdown`. A socket
 * that does not close in `forceCloseGraceMs` gets `terminate()`. The drain
 * always resolves, at the latest 2 x `forceCloseGraceMs` after the limit.
 *
 * Uses only the injected scheduler and clock (no real timers in this file).
 */
export class ConnectionDrainer {
  readonly #scheduler: Pick<TimerScheduler, "schedule">;
  readonly #clock: Pick<Clock, "now">;
  readonly #forceCloseGraceMs: number;
  readonly #sockets = new Set<DrainableSocket>();

  #phase: DrainPhase = "serving";
  #promise: Promise<DrainResult> | null = null;
  #resolve: ((result: DrainResult) => void) | null = null;
  #cancelTimer: (() => void) | null = null;
  #startedAt = 0;
  #outcome: DrainOutcome = "idle";
  #closedByServer = 0;
  #terminated = 0;

  constructor(options: ConnectionDrainerOptions) {
    const graceMs = options.forceCloseGraceMs ?? DEFAULT_FORCE_CLOSE_GRACE_MS;
    if (!Number.isFinite(graceMs) || graceMs < 0) {
      throw new RangeError(`forceCloseGraceMs must be >= 0, got ${graceMs}`);
    }
    this.#scheduler = options.scheduler;
    this.#clock = options.clock;
    this.#forceCloseGraceMs = graceMs;
  }

  get isDraining(): boolean {
    return this.#phase !== "serving";
  }

  get openCount(): number {
    return this.#sockets.size;
  }

  /**
   * Adds a socket to the open set. The socket leaves the set on its `close` event.
   * After the close phase starts, a new socket gets the notice and a close at once.
   */
  track(socket: DrainableSocket): void {
    if (this.#sockets.has(socket) || socket.readyState === WebSocket.CLOSED) {
      return;
    }
    this.#sockets.add(socket);
    socket.once("close", () => {
      this.#onSocketClosed(socket);
    });
    if (
      this.#phase === "closing" ||
      this.#phase === "terminating" ||
      this.#phase === "done"
    ) {
      this.#closeSocket(socket);
    }
  }

  /**
   * Starts the drain. A second call returns the same promise.
   */
  drain(maxDrainMs: number): Promise<DrainResult> {
    if (this.#promise) {
      return this.#promise;
    }
    if (!Number.isFinite(maxDrainMs) || maxDrainMs < 0) {
      throw new RangeError(`maxDrainMs must be >= 0, got ${maxDrainMs}`);
    }
    this.#phase = "waiting";
    this.#startedAt = this.#clock.now();
    this.#promise = new Promise<DrainResult>((resolve) => {
      this.#resolve = resolve;
    });

    if (this.#sockets.size === 0) {
      this.#finish();
    } else if (maxDrainMs === 0) {
      this.#startClosePhase("deadline");
    } else {
      this.#cancelTimer = this.#scheduler.schedule(maxDrainMs, () => {
        this.#cancelTimer = null;
        this.#startClosePhase("deadline");
      });
    }
    return this.#promise;
  }

  /**
   * Ends the wait at once (a second signal). Has an effect only in the wait phase.
   */
  forceNow(): void {
    if (this.#phase !== "waiting") {
      return;
    }
    this.#clearTimer();
    this.#startClosePhase("forced");
  }

  #startClosePhase(outcome: Exclude<DrainOutcome, "idle">): void {
    this.#phase = "closing";
    this.#outcome = outcome;
    for (const socket of [...this.#sockets]) {
      if (this.#sockets.has(socket)) {
        this.#closeSocket(socket);
      }
    }
    if (this.#phase !== "closing") {
      return;
    }
    this.#cancelTimer = this.#scheduler.schedule(this.#forceCloseGraceMs, () => {
      this.#cancelTimer = null;
      this.#startTerminatePhase();
    });
  }

  #startTerminatePhase(): void {
    this.#phase = "terminating";
    for (const socket of [...this.#sockets]) {
      if (this.#sockets.has(socket)) {
        this.#terminated += 1;
        socket.terminate();
      }
    }
    if (this.#phase !== "terminating") {
      return;
    }
    this.#cancelTimer = this.#scheduler.schedule(this.#forceCloseGraceMs, () => {
      this.#cancelTimer = null;
      this.#finish();
    });
  }

  #closeSocket(socket: DrainableSocket): void {
    this.#closedByServer += 1;
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    socket.send(JSON.stringify(SHUTDOWN_NOTICE), () => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(SHUTDOWN_CLOSE_CODE, SHUTDOWN_CLOSE_REASON);
      }
    });
  }

  #onSocketClosed(socket: DrainableSocket): void {
    if (!this.#sockets.delete(socket)) {
      return;
    }
    if (
      this.#sockets.size === 0 &&
      this.#phase !== "serving" &&
      this.#phase !== "done"
    ) {
      this.#finish();
    }
  }

  #clearTimer(): void {
    const cancel = this.#cancelTimer;
    this.#cancelTimer = null;
    cancel?.();
  }

  #finish(): void {
    this.#clearTimer();
    this.#phase = "done";
    const resolve = this.#resolve;
    this.#resolve = null;
    resolve?.({
      outcome: this.#outcome,
      waitedMs: Math.max(0, this.#clock.now() - this.#startedAt),
      closedByServer: this.#closedByServer,
      terminated: this.#terminated,
      unclosed: this.#sockets.size,
    });
  }
}
