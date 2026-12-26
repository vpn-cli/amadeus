// Locked test of run 20261226-0636-keyless, subtask S1: the demo STT adapter.
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../runtime/clock.js";
import { VirtualTimerScheduler } from "../../runtime/timers.js";
import type { SttEvent, SttSession, SttSessionConfig } from "../types.js";
import { DEMO_STT_NAME, DemoSttAdapter } from "./demo-stt.js";

const LINES = ["Line one.", "Line two?", "Line three.", "Line four.", "Line five."];
const CFG: SttSessionConfig = { sampleRate: 16000, channels: 1, encoding: "linear16" };

function makeScheduler(): VirtualTimerScheduler {
  return new VirtualTimerScheduler(new VirtualClock());
}

/** Lets the pending promise callbacks run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Reads the events until the iterable ends. Call it only after close(). */
async function drain(session: SttSession): Promise<SttEvent[]> {
  const out: SttEvent[] = [];
  for await (const event of session.events) {
    out.push(event);
  }
  return out;
}

function final(turnId: number, text: string): SttEvent {
  return { type: "final", turnId, text, fromFinalize: true };
}

describe("DemoSttAdapter", () => {
  it("has the name demo-stt and no partials", () => {
    const adapter = new DemoSttAdapter({ scheduler: makeScheduler(), lines: LINES });
    expect(DEMO_STT_NAME).toBe("demo-stt");
    expect(adapter.name).toBe("demo-stt");
    expect(adapter.capabilities).toEqual({ streaming: true, partials: false });
  });

  it("throws an Invalid demo script error for an empty line list", () => {
    expect(() => new DemoSttAdapter({ scheduler: makeScheduler(), lines: [] })).toThrowError(
      /^Invalid demo script/,
    );
  });

  it("gives the lines 1, 2, 3, 4, 5, 1 for 6 finalize calls, each with its own turnId", async () => {
    const scheduler = makeScheduler();
    const adapter = new DemoSttAdapter({ scheduler, lines: LINES });
    const session = await adapter.open(CFG);
    for (let turnId = 1; turnId <= 6; turnId += 1) {
      session.startTurn(turnId);
      session.push(new Uint8Array(640));
      await session.finalize(turnId);
      scheduler.advanceBy(80);
    }
    await session.close();
    const events = await drain(session);
    expect(events).toStrictEqual([
      final(1, LINES[0]!),
      final(2, LINES[1]!),
      final(3, LINES[2]!),
      final(4, LINES[3]!),
      final(5, LINES[4]!),
      final(6, LINES[0]!),
    ]);
    for (const event of events) {
      expect(event).not.toHaveProperty("usage");
    }
  });

  it("gives no event before latencyMs (default 80) is complete", async () => {
    const scheduler = makeScheduler();
    const session = await new DemoSttAdapter({ scheduler, lines: LINES }).open(CFG);
    const iterator = session.events[Symbol.asyncIterator]();
    session.startTurn(1);
    for (let i = 0; i < 10; i += 1) {
      session.push(new Uint8Array(640));
    }
    await session.finalize(1);
    const next = iterator.next();
    let settled = false;
    void next.then(() => {
      settled = true;
    });
    scheduler.advanceBy(79);
    await settle();
    expect(settled).toBe(false);
    scheduler.advanceBy(1);
    await expect(next).resolves.toStrictEqual({ value: final(1, LINES[0]!), done: false });
    await session.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("uses the latencyMs option, and 2 finalize calls before that time give lines 1 and 2", async () => {
    const scheduler = makeScheduler();
    const session = await new DemoSttAdapter({ scheduler, lines: LINES, latencyMs: 30 }).open(CFG);
    await session.finalize(1);
    await session.finalize(2);
    scheduler.advanceBy(29);
    expect(scheduler.liveCount).toBe(2);
    scheduler.advanceBy(1);
    expect(scheduler.liveCount).toBe(0);
    await session.close();
    expect(await drain(session)).toStrictEqual([final(1, LINES[0]!), final(2, LINES[1]!)]);
  });

  it("ends the events on close(), cancels the open final and its timer, and a second close is safe", async () => {
    const scheduler = makeScheduler();
    const session = await new DemoSttAdapter({ scheduler, lines: LINES }).open(CFG);
    const iterator = session.events[Symbol.asyncIterator]();
    await session.finalize(1);
    expect(scheduler.liveCount).toBe(1);
    const next = iterator.next();
    await session.close();
    await expect(next).resolves.toMatchObject({ done: true });
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(1_000);
    await expect(session.close()).resolves.toBeUndefined();
    await session.finalize(2);
    scheduler.advanceBy(1_000);
    expect(scheduler.liveCount).toBe(0);
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it("starts each adapter at line 1", async () => {
    const scheduler = makeScheduler();
    const a = await new DemoSttAdapter({ scheduler, lines: LINES }).open(CFG);
    const b = await new DemoSttAdapter({ scheduler, lines: LINES }).open(CFG);
    await a.finalize(1);
    await a.finalize(2);
    await b.finalize(1);
    scheduler.advanceBy(80);
    await a.close();
    await b.close();
    expect(await drain(a)).toStrictEqual([final(1, LINES[0]!), final(2, LINES[1]!)]);
    expect(await drain(b)).toStrictEqual([final(1, LINES[0]!)]);
  });

  it("shares one line position between the sessions of one adapter", async () => {
    const scheduler = makeScheduler();
    const adapter = new DemoSttAdapter({ scheduler, lines: LINES });
    const first = await adapter.open(CFG);
    const second = await adapter.open(CFG);
    await first.finalize(1);
    await second.finalize(2);
    scheduler.advanceBy(80);
    await first.close();
    await second.close();
    expect(await drain(first)).toStrictEqual([final(1, LINES[0]!)]);
    expect(await drain(second)).toStrictEqual([final(2, LINES[1]!)]);
  });
});
