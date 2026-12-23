import { VirtualTimerScheduler } from "@amadeus/server/src/runtime/timers.js";
import { describe, expect, it } from "vitest";
import { EvalClock } from "./eval-clock.js";

const WALL = Date.parse("2026-01-15T10:00:00+05:30");

describe("EvalClock", () => {
  it("starts at virtual time 0 and at the given wall time", () => {
    const clock = new EvalClock(WALL);

    expect(clock.now()).toBe(0);
    expect(clock.wallNow()).toBe(WALL);
  });

  it("keeps the wall time when the virtual time moves", () => {
    const clock = new EvalClock(WALL);

    clock.advance(90_000);
    clock.setNow(125_000);

    expect(clock.now()).toBe(125_000);
    expect(clock.wallNow()).toBe(WALL);
  });

  it("changes the wall time only with setWallNow", () => {
    const clock = new EvalClock(WALL);

    clock.setWallNow(WALL + 30_000);

    expect(clock.wallNow()).toBe(WALL + 30_000);
    expect(clock.now()).toBe(0);
  });

  it("drives the virtual timer scheduler of the server", () => {
    const clock = new EvalClock(WALL);
    const scheduler = new VirtualTimerScheduler(clock);
    const fired: number[] = [];
    scheduler.schedule(40, () => fired.push(clock.now()));

    scheduler.advanceBy(100);

    expect(fired).toEqual([40]);
    expect(clock.now()).toBe(100);
    expect(clock.wallNow()).toBe(WALL);
  });
});
