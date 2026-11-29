import type { AdapterClock } from "../adapters/types.js";

export interface Clock extends AdapterClock {
  /** Monotonic milliseconds for latency measurements and timer scheduling. */
  now(): number;
  /** Wall-clock epoch milliseconds for persistence timestamps. */
  wallNow(): number;
}

/**
 * Production clock backed by performance.now() and Date.now().
 */
export class SystemClock implements Clock {
  now(): number {
    return performance.now();
  }

  wallNow(): number {
    return Date.now();
  }
}

/**
 * Deterministic virtual clock for unit tests.
 */
export class VirtualClock implements Clock {
  #nowMs: number;
  readonly #wallBaseMs: number;

  constructor(initialNowMs = 0, wallBaseMs = 1_700_000_000_000) {
    this.#nowMs = initialNowMs;
    this.#wallBaseMs = wallBaseMs;
  }

  now(): number {
    return this.#nowMs;
  }

  wallNow(): number {
    return this.#wallBaseMs + this.#nowMs;
  }

  advance(ms: number): void {
    if (ms < 0) {
      throw new RangeError(`Cannot move virtual clock backwards by ${ms} ms`);
    }
    this.#nowMs += ms;
  }

  setNow(ms: number): void {
    if (ms < this.#nowMs) {
      throw new RangeError(
        `Cannot set virtual clock backwards: ${ms} < ${this.#nowMs}`,
      );
    }
    this.#nowMs = ms;
  }
}
