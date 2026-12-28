import type { TimerScheduler } from "../runtime/timers.js";

/**
 * The timer part of the data retention rule (DATA_RETENTION_DAYS). The job runs one sweep at
 * delay 0 after start(), then one sweep each `intervalMs` after the end of the sweep before.
 * Two sweeps never run at the same time. The sweep runs on the main thread in short batches,
 * and stop() aborts the signal of a running sweep, so the sweep stops before its next batch.
 */

/** The time between the end of one sweep and the start of the next sweep: 1 hour. */
export const RETENTION_SWEEP_INTERVAL_MS = 3_600_000;

/** The maximum time that onClose waits for a running sweep after it aborts the sweep: 2000 ms. */
export const RETENTION_STOP_TIMEOUT_MS = 2_000;

export interface DataRetentionJobOptions {
  /** Gives the timers. The default scheduler of buildApp has unref'd Node timers. */
  readonly scheduler: Pick<TimerScheduler, "schedule">;
  /**
   * Runs one sweep. A rejected sweep does not stop the job. The signal aborts when stop() is
   * called: the sweep must then stop at its next check.
   */
  readonly sweep: (signal: AbortSignal) => Promise<unknown>;
  /** Default: RETENTION_SWEEP_INTERVAL_MS. */
  readonly intervalMs?: number;
}

export class DataRetentionJob {
  readonly #scheduler: Pick<TimerScheduler, "schedule">;
  readonly #sweep: (signal: AbortSignal) => Promise<unknown>;
  readonly #intervalMs: number;
  readonly #abort = new AbortController();
  #started = false;
  #stopped = false;
  #cancelTimer: (() => void) | null = null;
  #running: Promise<void> | null = null;
  #completedSweeps = 0;

  constructor(options: DataRetentionJobOptions) {
    this.#scheduler = options.scheduler;
    this.#sweep = options.sweep;
    this.#intervalMs = options.intervalMs ?? RETENTION_SWEEP_INTERVAL_MS;
  }

  /** Schedules the first sweep at delay 0. A second call, or a call after stop(), does nothing. */
  start(): void {
    if (this.#started || this.#stopped) {
      return;
    }
    this.#started = true;
    this.#scheduleSweep(0);
  }

  /** The count of sweeps that ended (resolved or rejected). */
  get completedSweeps(): number {
    return this.#completedSweeps;
  }

  /** Resolves when no sweep runs. It resolves at once when no sweep runs. */
  idle(): Promise<void> {
    return this.#running ?? Promise.resolve();
  }

  /**
   * Cancels the scheduled timer, aborts the signal of a running sweep and waits for the end of
   * that sweep. It never rejects. After stop, no sweep starts and no timer is scheduled.
   */
  async stop(): Promise<void> {
    this.#halt();
    if (this.#running !== null) {
      await this.#running;
    }
  }

  /**
   * Like stop(), but waits for a running sweep for a maximum of `timeoutMs` (a timer of the
   * scheduler). It never rejects. It resolves true when no sweep runs, and false when the time
   * limit came first. After false, the sweep can still run, but its signal is aborted.
   */
  stopWithin(timeoutMs: number): Promise<boolean> {
    this.#halt();
    const running = this.#running;
    if (running === null) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const cancel = this.#scheduler.schedule(timeoutMs, () => {
        resolve(false);
      });
      void running.then(() => {
        cancel();
        resolve(true);
      });
    });
  }

  #halt(): void {
    this.#stopped = true;
    this.#abort.abort();
    this.#cancelTimer?.();
    this.#cancelTimer = null;
  }

  #scheduleSweep(delayMs: number): void {
    this.#cancelTimer = this.#scheduler.schedule(delayMs, () => {
      this.#cancelTimer = null;
      this.#runSweep();
    });
  }

  #runSweep(): void {
    if (this.#stopped || this.#running !== null) {
      return;
    }
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(this.#sweep(this.#abort.signal));
    } catch (err) {
      result = Promise.reject(err);
    }
    this.#running = result
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        this.#completedSweeps += 1;
        this.#running = null;
        if (!this.#stopped) {
          this.#scheduleSweep(this.#intervalMs);
        }
      });
  }
}
