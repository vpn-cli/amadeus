import type { AdapterScheduler } from "../adapters/types.js";
import type { VirtualClock } from "./clock.js";

export interface TimerScheduler extends AdapterScheduler {
  readonly liveCount: number;
  scheduleKeyed(
    key: string,
    gen: number,
    delayMs: number,
    callback: (gen: number) => void,
  ): void;
  cancelKeyed(key: string, gen?: number): void;
  cancelAll(): void;
}

interface KeyedEntry {
  readonly gen: number;
  readonly cancel: () => void;
}

/**
 * Production TimerScheduler using unref'd Node timers and generation-guarded keys.
 */
export class NodeTimerScheduler implements TimerScheduler {
  readonly #handles = new Set<ReturnType<typeof setTimeout>>();
  readonly #keyed = new Map<string, KeyedEntry>();

  get liveCount(): number {
    return this.#handles.size;
  }

  schedule(delayMs: number, callback: () => void): () => void {
    let active = true;
    const handle = setTimeout(() => {
      if (!active) {
        return;
      }
      active = false;
      this.#handles.delete(handle);
      callback();
    }, Math.max(0, delayMs));
    handle.unref?.();
    this.#handles.add(handle);

    return () => {
      if (!active) {
        return;
      }
      active = false;
      clearTimeout(handle);
      this.#handles.delete(handle);
    };
  }

  scheduleKeyed(
    key: string,
    gen: number,
    delayMs: number,
    callback: (gen: number) => void,
  ): void {
    this.cancelKeyed(key);
    const entry: { readonly gen: number; cancel: () => void } = {
      gen,
      cancel: () => {},
    };
    entry.cancel = this.schedule(delayMs, () => {
      if (this.#keyed.get(key) === entry) {
        this.#keyed.delete(key);
      }
      callback(gen);
    });
    this.#keyed.set(key, entry);
  }

  cancelKeyed(key: string, gen?: number): void {
    const existing = this.#keyed.get(key);
    if (!existing) {
      return;
    }
    if (gen !== undefined && existing.gen !== gen) {
      return;
    }
    this.#keyed.delete(key);
    existing.cancel();
  }

  cancelAll(): void {
    this.#keyed.clear();
    for (const handle of this.#handles) {
      clearTimeout(handle);
    }
    this.#handles.clear();
  }
}

interface VirtualTask {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
  cancelled: boolean;
}

/**
 * Deterministic virtual TimerScheduler backed by a VirtualClock for unit tests.
 */
export class VirtualTimerScheduler implements TimerScheduler {
  readonly #clock: VirtualClock;
  readonly #tasks = new Map<number, VirtualTask>();
  readonly #keyed = new Map<string, KeyedEntry>();
  #nextId = 1;

  constructor(clock: VirtualClock) {
    this.#clock = clock;
  }

  get liveCount(): number {
    return this.#tasks.size;
  }

  schedule(delayMs: number, callback: () => void): () => void {
    const id = this.#nextId++;
    const task: VirtualTask = {
      id,
      at: this.#clock.now() + Math.max(0, delayMs),
      callback,
      cancelled: false,
    };
    this.#tasks.set(id, task);

    return () => {
      if (task.cancelled) {
        return;
      }
      task.cancelled = true;
      this.#tasks.delete(id);
    };
  }

  scheduleKeyed(
    key: string,
    gen: number,
    delayMs: number,
    callback: (gen: number) => void,
  ): void {
    this.cancelKeyed(key);
    const entry: { readonly gen: number; cancel: () => void } = {
      gen,
      cancel: () => {},
    };
    entry.cancel = this.schedule(delayMs, () => {
      if (this.#keyed.get(key) === entry) {
        this.#keyed.delete(key);
      }
      callback(gen);
    });
    this.#keyed.set(key, entry);
  }

  cancelKeyed(key: string, gen?: number): void {
    const existing = this.#keyed.get(key);
    if (!existing) {
      return;
    }
    if (gen !== undefined && existing.gen !== gen) {
      return;
    }
    this.#keyed.delete(key);
    existing.cancel();
  }

  cancelAll(): void {
    this.#keyed.clear();
    for (const task of this.#tasks.values()) {
      task.cancelled = true;
    }
    this.#tasks.clear();
  }

  /**
   * Advances the virtual clock by `ms` and fires all due timers in timestamp order.
   */
  advanceBy(ms: number): void {
    if (ms < 0) {
      throw new RangeError(`Cannot advance timers by negative ${ms} ms`);
    }
    const target = this.#clock.now() + ms;
    while (true) {
      let earliest: VirtualTask | null = null;
      for (const task of this.#tasks.values()) {
        if (task.cancelled || task.at > target) {
          continue;
        }
        if (
          earliest === null ||
          task.at < earliest.at ||
          (task.at === earliest.at && task.id < earliest.id)
        ) {
          earliest = task;
        }
      }
      if (!earliest) {
        break;
      }
      this.#tasks.delete(earliest.id);
      earliest.cancelled = true;
      if (earliest.at > this.#clock.now()) {
        this.#clock.setNow(earliest.at);
      }
      earliest.callback();
    }
    if (target > this.#clock.now()) {
      this.#clock.setNow(target);
    }
  }
}
