import type { TimerScheduler } from "../runtime/timers.js";

/**
 * The timer part of the data retention rule (DATA_RETENTION_DAYS). The job runs one sweep at
 * delay 0 after start(), then one sweep each `intervalMs` after the end of the sweep before.
 * Two sweeps never run at the same time. The job is not in the audio path of a call.
 */

/** The time between the end of one sweep and the start of the next sweep: 1 hour. */
export const RETENTION_SWEEP_INTERVAL_MS = 3_600_000;

export interface DataRetentionJobOptions {
  /** Gives the timers. The default scheduler of buildApp has unref'd Node timers. */
  readonly scheduler: Pick<TimerScheduler, "schedule">;
  /** Runs one sweep. A rejected sweep does not stop the job. */
  readonly sweep: () => Promise<unknown>;
  /** Default: RETENTION_SWEEP_INTERVAL_MS. */
  readonly intervalMs?: number;
}

export class DataRetentionJob {
  readonly #scheduler: Pick<TimerScheduler, "schedule">;
  readonly #sweep: () => Promise<unknown>;
  readonly #intervalMs: number;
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
   * Cancels the scheduled timer and waits for the end of a running sweep. It never rejects.
   * After stop, no sweep starts and no timer is scheduled.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    if (this.#running !== null) {
      await this.#running;
    }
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
      result = Promise.resolve(this.#sweep());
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
