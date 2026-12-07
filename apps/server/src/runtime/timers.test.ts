import { describe, expect, it, vi } from "vitest";
import { SystemClock, VirtualClock } from "./clock.js";
import { NodeTimerScheduler, VirtualTimerScheduler } from "./timers.js";

describe("clock and timer schedulers", () => {
  it("SystemClock returns monotonic now() and epoch wallNow()", () => {
    const clock = new SystemClock();
    const t1 = clock.now();
    const t2 = clock.now();
    expect(t2).toBeGreaterThanOrEqual(t1);
    expect(clock.wallNow()).toBeGreaterThan(1_700_000_000_000);
  });

  it("VirtualClock advances monotonically and rejects backwards moves", () => {
    const clock = new VirtualClock(100, 2_000_000);
    expect(clock.now()).toBe(100);
    expect(clock.wallNow()).toBe(2_000_100);
    clock.advance(50);
    expect(clock.now()).toBe(150);
    expect(() => clock.advance(-1)).toThrow();
    expect(() => clock.setNow(100)).toThrow();
  });

  it("VirtualTimerScheduler fires keyed timers in order and ignores mismatched gen cancels", () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const fired: string[] = [];

    scheduler.scheduleKeyed("silence", 1, 100, (gen) =>
      fired.push(`silence:${gen}@${clock.now()}`),
    );
    // Scheduling same key with gen 2 replaces gen 1.
    scheduler.scheduleKeyed("silence", 2, 150, (gen) =>
      fired.push(`silence:${gen}@${clock.now()}`),
    );
    scheduler.scheduleKeyed("tool", 1, 50, (gen) =>
      fired.push(`tool:${gen}@${clock.now()}`),
    );
    expect(scheduler.liveCount).toBe(2);

    // Mismatched gen cancel is a no-op.
    scheduler.cancelKeyed("silence", 1);
    expect(scheduler.liveCount).toBe(2);

    scheduler.advanceBy(200);
    expect(fired).toEqual(["tool:1@50", "silence:2@150"]);
    expect(scheduler.liveCount).toBe(0);
    expect(clock.now()).toBe(200);
  });

  it("VirtualTimerScheduler cancelAll leaves 0 live timers", () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const cb = vi.fn();

    scheduler.schedule(10, cb);
    scheduler.scheduleKeyed("max_call", 1, 500, cb);
    expect(scheduler.liveCount).toBe(2);

    scheduler.cancelAll();
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(1000);
    expect(cb).not.toHaveBeenCalled();
  });

  it("NodeTimerScheduler unrefs timers, fires callbacks, and clears all on cancelAll", async () => {
    const scheduler = new NodeTimerScheduler();
    const fired: number[] = [];

    scheduler.scheduleKeyed("k1", 1, 10, (gen) => fired.push(gen));
    scheduler.scheduleKeyed("k2", 1, 5000, (gen) => fired.push(gen));
    expect(scheduler.liveCount).toBe(2);

    await vi.waitFor(() => expect(fired).toEqual([1]), { timeout: 2000 });
    expect(fired).toEqual([1]);
    expect(scheduler.liveCount).toBe(1);

    scheduler.cancelAll();
    expect(scheduler.liveCount).toBe(0);
  });
});
