import { describe, expect, it, vi } from "vitest";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { DataRetentionJob, RETENTION_STOP_TIMEOUT_MS, RETENTION_SWEEP_INTERVAL_MS } from "./job.js";

// Locked test of the verifier (run 20261228-0202-retain, subtask S4).
// The virtual scheduler gives the time: no test waits for real hours.

function deferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function setup(sweep: (signal: AbortSignal) => Promise<unknown>, intervalMs?: number) {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const job = new DataRetentionJob({
    scheduler,
    sweep,
    ...(intervalMs !== undefined ? { intervalMs } : {}),
  });
  return { clock, scheduler, job };
}

describe("DataRetentionJob", () => {
  it("runs the first sweep at delay 0 after start(), then the next sweep 3_600_000 ms after the end of a sweep", async () => {
    expect(RETENTION_SWEEP_INTERVAL_MS).toBe(3_600_000);
    const sweep = vi.fn(async () => undefined);
    const { scheduler, job } = setup(sweep);
    expect(scheduler.liveCount).toBe(0);
    expect(job.completedSweeps).toBe(0);

    job.start();
    expect(scheduler.liveCount).toBe(1);
    expect(sweep).toHaveBeenCalledTimes(0);

    scheduler.advanceBy(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    await job.idle();
    expect(job.completedSweeps).toBe(1);
    expect(scheduler.liveCount).toBe(1);

    scheduler.advanceBy(3_599_999);
    expect(sweep).toHaveBeenCalledTimes(1);
    scheduler.advanceBy(1);
    expect(sweep).toHaveBeenCalledTimes(2);
    await job.idle();
    expect(job.completedSweeps).toBe(2);
    expect(scheduler.liveCount).toBe(1);

    await job.stop();
    expect(scheduler.liveCount).toBe(0);
  });

  it("a second start() adds no timer", async () => {
    const sweep = vi.fn(async () => undefined);
    const { scheduler, job } = setup(sweep);
    job.start();
    job.start();
    expect(scheduler.liveCount).toBe(1);
    scheduler.advanceBy(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    await job.idle();
    job.start();
    expect(scheduler.liveCount).toBe(1);
    scheduler.advanceBy(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    await job.stop();
  });

  it("a rejected sweep counts as completed, and the job schedules the next sweep", async () => {
    const sweep = vi.fn(() => Promise.reject(new Error("sweep failed")));
    const { scheduler, job } = setup(sweep);
    job.start();
    scheduler.advanceBy(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    await job.idle();
    expect(job.completedSweeps).toBe(1);
    expect(scheduler.liveCount).toBe(1);

    scheduler.advanceBy(3_600_000);
    expect(sweep).toHaveBeenCalledTimes(2);
    await job.idle();
    expect(job.completedSweeps).toBe(2);
    expect(scheduler.liveCount).toBe(1);
    await job.stop();
  });

  it("never starts a second sweep while a sweep runs", async () => {
    const pending = deferred();
    const sweep = vi.fn(() => pending.promise);
    const { scheduler, job } = setup(sweep);
    job.start();
    scheduler.advanceBy(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    scheduler.advanceBy(36_000_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(job.completedSweeps).toBe(0);

    pending.resolve();
    await job.idle();
    expect(job.completedSweeps).toBe(1);
    expect(scheduler.liveCount).toBe(1);
    await job.stop();
  });

  it("stop() during a sweep settles only after the sweep ends; then no timer and no new sweep", async () => {
    const pending = deferred();
    const sweep = vi.fn(() => pending.promise);
    const { scheduler, job } = setup(sweep);
    job.start();
    scheduler.advanceBy(0);
    expect(sweep).toHaveBeenCalledTimes(1);

    let settled = false;
    const stopping = job.stop().then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);

    pending.resolve();
    await stopping;
    expect(settled).toBe(true);
    expect(job.completedSweeps).toBe(1);
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(36_000_000);
    expect(sweep).toHaveBeenCalledTimes(1);

    job.start();
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(36_000_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("stop() never rejects, also when the running sweep rejects", async () => {
    const pending = deferred();
    const sweep = vi.fn(() => pending.promise);
    const { scheduler, job } = setup(sweep);
    job.start();
    scheduler.advanceBy(0);
    const stopping = job.stop();
    pending.reject(new Error("sweep failed"));
    await expect(stopping).resolves.toBeUndefined();
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(36_000_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("stop() before the first sweep cancels the timer, and a job that never started stops at once", async () => {
    const sweep = vi.fn(async () => undefined);
    const { scheduler, job } = setup(sweep);
    job.start();
    expect(scheduler.liveCount).toBe(1);
    await expect(job.stop()).resolves.toBeUndefined();
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(36_000_000);
    expect(sweep).not.toHaveBeenCalled();

    const other = setup(sweep);
    await expect(other.job.stop()).resolves.toBeUndefined();
    other.job.start();
    expect(other.scheduler.liveCount).toBe(0);
  });

  it("gives each sweep a signal that is not aborted, and stop() during a sweep aborts it before the sweep ends", async () => {
    const pending = deferred();
    const signals: AbortSignal[] = [];
    const sweep = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return pending.promise;
    });
    const { scheduler, job } = setup(sweep);
    job.start();
    scheduler.advanceBy(0);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    const stopping = job.stop();
    expect(signals[0]!.aborted).toBe(true);
    pending.resolve();
    await stopping;
    expect(job.completedSweeps).toBe(1);
  });

  it("the signal stays not aborted over 2 sweeps when stop() is not called", async () => {
    const signals: AbortSignal[] = [];
    const sweep = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
    });
    const { scheduler, job } = setup(sweep);
    job.start();
    scheduler.advanceBy(0);
    await job.idle();
    scheduler.advanceBy(3_600_000);
    await job.idle();
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    await job.stop();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

    it("RETENTION_STOP_TIMEOUT_MS is 2000", () => {
    expect(RETENTION_STOP_TIMEOUT_MS).toBe(2000);
  });

  it("stopWithin() resolves true at once when no sweep runs, and cancels the timer of the next sweep", async () => {
    const sweep = vi.fn(async () => undefined);
    const { scheduler, job } = setup(sweep);
    job.start();
    expect(scheduler.liveCount).toBe(1);
    await expect(job.stopWithin(2000)).resolves.toBe(true);
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(36_000_000);
    expect(sweep).not.toHaveBeenCalled();
  });

  it("stopWithin() resolves true when the sweep ends before the limit, and leaves no timer", async () => {
    const pending = deferred();
    const signals: AbortSignal[] = [];
    const sweep = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return pending.promise;
    });
    const { scheduler, job } = setup(sweep);
    job.start();
    scheduler.advanceBy(0);
    const stopping = job.stopWithin(2000);
    expect(signals[0]!.aborted).toBe(true);
    expect(scheduler.liveCount).toBe(1);
    scheduler.advanceBy(1999);
    pending.resolve();
    await expect(stopping).resolves.toBe(true);
    expect(scheduler.liveCount).toBe(0);
    expect(job.completedSweeps).toBe(1);
  });

  it("stopWithin() resolves false at the limit when the sweep does not end, and starts no new sweep", async () => {
    const pending = deferred();
    const sweep = vi.fn(() => pending.promise);
    const { scheduler, job } = setup(sweep);
    job.start();
    scheduler.advanceBy(0);
    let result: boolean | undefined;
    const stopping = job.stopWithin(2000).then((value) => {
      result = value;
    });
    scheduler.advanceBy(1999);
    await flush();
    expect(result).toBeUndefined();
    scheduler.advanceBy(1);
    await stopping;
    expect(result).toBe(false);
    expect(scheduler.liveCount).toBe(0);

    // The sweep ends later: the job schedules no next sweep.
    pending.resolve();
    await job.idle();
    expect(job.completedSweeps).toBe(1);
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(36_000_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("stopWithin() never rejects, also when the running sweep rejects", async () => {
    const pending = deferred();
    const sweep = vi.fn(() => pending.promise);
    const { scheduler, job } = setup(sweep);
    job.start();
    scheduler.advanceBy(0);
    const stopping = job.stopWithin(2000);
    pending.reject(new Error("sweep failed"));
    await expect(stopping).resolves.toBe(true);
    expect(scheduler.liveCount).toBe(0);
  });

  it("idle() resolves at once when no sweep runs", async () => {
    const sweep = vi.fn(async () => undefined);
    const { job } = setup(sweep);
    await expect(job.idle()).resolves.toBeUndefined();
  });

  it("uses intervalMs in place of the default interval", async () => {
    const sweep = vi.fn(async () => undefined);
    const { scheduler, job } = setup(sweep, 500);
    job.start();
    scheduler.advanceBy(0);
    await job.idle();
    scheduler.advanceBy(499);
    expect(sweep).toHaveBeenCalledTimes(1);
    scheduler.advanceBy(1);
    expect(sweep).toHaveBeenCalledTimes(2);
    await job.idle();
    await job.stop();
  });
});
