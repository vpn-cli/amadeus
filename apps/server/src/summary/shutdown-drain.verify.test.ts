import { describe, expect, it, vi } from "vitest";
import type { DrainResult } from "../lifecycle/drain.js";
import type { ShutdownDrainer } from "../lifecycle/shutdown.js";
import { VirtualClock } from "../runtime/clock.js";
import { withSummaryDrain, type SummaryDrainTarget } from "./shutdown-drain.js";

const RESULT: DrainResult = { outcome: "idle", waitedMs: 300, closedByServer: 0, terminated: 0, unclosed: 0 };

function controlledInner(): {
  inner: ShutdownDrainer;
  resolve: (value: DrainResult) => void;
  reject: (err: unknown) => void;
  forceNow: ReturnType<typeof vi.fn>;
} {
  let resolve: (value: DrainResult) => void = () => {};
  let reject: (err: unknown) => void = () => {};
  const forceNow = vi.fn();
  const inner: ShutdownDrainer = {
    drain: vi.fn(
      () =>
        new Promise<DrainResult>((res, rej) => {
          resolve = res;
          reject = rej;
        }),
    ),
    forceNow,
  };
  return {
    inner,
    resolve: (value) => resolve(value),
    reject: (err) => reject(err),
    forceNow,
  };
}

function target(): SummaryDrainTarget & {
  drain: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
} {
  return {
    drain: vi.fn((maxWaitMs: number) => Promise.resolve(void maxWaitMs)),
    stop: vi.fn(),
  };
}

describe("verify S3: withSummaryDrain", () => {
  it("with summarizer null, returns the inner drainer itself", () => {
    const { inner } = controlledInner();
    expect(withSummaryDrain({ inner, summarizer: null, clock: new VirtualClock() })).toBe(inner);
  });

  it("inner drain takes 300 ms of 1000: the summarizer gets 700, and the result is the inner result", async () => {
    const clock = new VirtualClock();
    const { inner, resolve } = controlledInner();
    const summarizer = target();
    const drainer = withSummaryDrain({ inner, summarizer, clock });
    const promise = drainer.drain(1000);
    clock.advance(300);
    resolve(RESULT);
    const result = await promise;
    expect(result).toBe(RESULT);
    expect(inner.drain).toHaveBeenCalledWith(1000);
    expect(summarizer.drain).toHaveBeenCalledTimes(1);
    expect(summarizer.drain).toHaveBeenCalledWith(700);
  });

  it("inner drain takes 1200 ms of 1000: the summarizer gets 0", async () => {
    const clock = new VirtualClock();
    const { inner, resolve } = controlledInner();
    const summarizer = target();
    const drainer = withSummaryDrain({ inner, summarizer, clock });
    const promise = drainer.drain(1000);
    clock.advance(1200);
    resolve(RESULT);
    await promise;
    expect(summarizer.drain).toHaveBeenCalledTimes(1);
    expect(summarizer.drain).toHaveBeenCalledWith(0);
  });

  it("forceNow calls inner.forceNow and summarizer.stop one time each; a later drain end gives the summarizer 0", async () => {
    const clock = new VirtualClock();
    const { inner, resolve, forceNow } = controlledInner();
    const summarizer = target();
    const drainer = withSummaryDrain({ inner, summarizer, clock });
    const promise = drainer.drain(1000);
    clock.advance(100);
    drainer.forceNow();
    expect(forceNow).toHaveBeenCalledTimes(1);
    expect(summarizer.stop).toHaveBeenCalledTimes(1);
    resolve(RESULT);
    await promise;
    expect(summarizer.drain).toHaveBeenCalledTimes(1);
    expect(summarizer.drain).toHaveBeenCalledWith(0);
  });

  it("if inner drain rejects, summarizer.stop gets one call and the wrapper rejects with the same error", async () => {
    const clock = new VirtualClock();
    const { inner, reject } = controlledInner();
    const summarizer = target();
    const drainer = withSummaryDrain({ inner, summarizer, clock });
    const promise = drainer.drain(1000);
    const error = new Error("drain failed");
    reject(error);
    await expect(promise).rejects.toBe(error);
    expect(summarizer.stop).toHaveBeenCalledTimes(1);
  });
});
