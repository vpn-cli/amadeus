import { describe, expect, it, vi } from "vitest";
import type { DrainResult } from "../lifecycle/drain.js";
import type { ShutdownDrainer } from "../lifecycle/shutdown.js";
import { VirtualClock } from "../runtime/clock.js";
import { withSummaryDrain, type SummaryDrainTarget } from "./shutdown-drain.js";

const DONE: DrainResult = { outcome: "deadline", waitedMs: 300, closedByServer: 1, terminated: 0, unclosed: 0 };

interface Inner {
  readonly drainer: ShutdownDrainer;
  readonly drain: ReturnType<typeof vi.fn>;
  readonly forceNow: ReturnType<typeof vi.fn>;
  finish(result: DrainResult): void;
  fail(err: unknown): void;
}

function makeInner(): Inner {
  let finish: (result: DrainResult) => void = () => {};
  let fail: (err: unknown) => void = () => {};
  const drain = vi.fn(
    () =>
      new Promise<DrainResult>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
  );
  const forceNow = vi.fn();
  return {
    drainer: { drain, forceNow },
    drain,
    forceNow,
    finish: (result) => finish(result),
    fail: (err) => fail(err),
  };
}

function makeTarget(): SummaryDrainTarget & {
  readonly drain: ReturnType<typeof vi.fn>;
  readonly stop: ReturnType<typeof vi.fn>;
} {
  return { drain: vi.fn(() => Promise.resolve()), stop: vi.fn() };
}

describe("withSummaryDrain", () => {
  it("returns the inner drainer when there is no summarizer", () => {
    const inner = makeInner();
    expect(withSummaryDrain({ inner: inner.drainer, summarizer: null, clock: new VirtualClock() })).toBe(
      inner.drainer,
    );
  });

  it("gives the summarizer the rest of the limit (1000 - 300 = 700) and returns the inner result", async () => {
    const clock = new VirtualClock();
    const inner = makeInner();
    const summarizer = makeTarget();
    const drainer = withSummaryDrain({ inner: inner.drainer, summarizer, clock });
    const pending = drainer.drain(1000);
    expect(summarizer.drain).not.toHaveBeenCalled();
    clock.advance(300);
    inner.finish(DONE);
    await expect(pending).resolves.toBe(DONE);
    expect(inner.drain).toHaveBeenCalledWith(1000);
    expect(summarizer.drain).toHaveBeenCalledTimes(1);
    expect(summarizer.drain).toHaveBeenCalledWith(700);
    expect(summarizer.stop).not.toHaveBeenCalled();
  });

  it("gives the summarizer 0 when the inner drain used more than the limit", async () => {
    const clock = new VirtualClock();
    const inner = makeInner();
    const summarizer = makeTarget();
    const drainer = withSummaryDrain({ inner: inner.drainer, summarizer, clock });
    const pending = drainer.drain(1000);
    clock.advance(1200);
    inner.finish(DONE);
    await pending;
    expect(summarizer.drain).toHaveBeenCalledTimes(1);
    expect(summarizer.drain).toHaveBeenCalledWith(0);
  });

  it("waits for the summarizer drain before it resolves", async () => {
    const clock = new VirtualClock();
    const inner = makeInner();
    let release: () => void = () => {};
    const summarizer: SummaryDrainTarget = {
      drain: vi.fn(() => new Promise<void>((resolve) => (release = resolve))),
      stop: vi.fn(),
    };
    const drainer = withSummaryDrain({ inner: inner.drainer, summarizer, clock });
    let resolved = false;
    const pending = drainer.drain(1000).then(() => {
      resolved = true;
    });
    inner.finish(DONE);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);
    release();
    await pending;
    expect(resolved).toBe(true);
  });

  it("forceNow calls inner.forceNow and summarizer.stop one time each, and the later drain gets 0", async () => {
    const clock = new VirtualClock();
    const inner = makeInner();
    const summarizer = makeTarget();
    const drainer = withSummaryDrain({ inner: inner.drainer, summarizer, clock });
    const pending = drainer.drain(5000);
    clock.advance(50);
    drainer.forceNow();
    expect(inner.forceNow).toHaveBeenCalledTimes(1);
    expect(summarizer.stop).toHaveBeenCalledTimes(1);
    inner.finish(DONE);
    await expect(pending).resolves.toBe(DONE);
    expect(summarizer.drain).toHaveBeenCalledTimes(1);
    expect(summarizer.drain).toHaveBeenCalledWith(0);
  });

  it("stops the summarizer and rejects with the same error when the inner drain rejects", async () => {
    const clock = new VirtualClock();
    const inner = makeInner();
    const summarizer = makeTarget();
    const drainer = withSummaryDrain({ inner: inner.drainer, summarizer, clock });
    const pending = drainer.drain(1000);
    const error = new Error("drain broke");
    inner.fail(error);
    await expect(pending).rejects.toBe(error);
    expect(summarizer.stop).toHaveBeenCalledTimes(1);
    expect(summarizer.drain).not.toHaveBeenCalled();
  });
});
