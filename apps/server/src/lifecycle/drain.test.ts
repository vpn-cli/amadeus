import { EventEmitter } from "node:events";
import { ServerJsonEventSchema } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import {
  ConnectionDrainer,
  DEFAULT_FORCE_CLOSE_GRACE_MS,
  SHUTDOWN_CLOSE_CODE,
  SHUTDOWN_CLOSE_REASON,
  SHUTDOWN_NOTICE,
  type DrainResult,
  type DrainableSocket,
} from "./drain.js";

interface CloseCall {
  readonly code: number | undefined;
  readonly reason: string | undefined;
}

class FakeSocket extends EventEmitter implements DrainableSocket {
  readyState: number = WebSocket.OPEN;
  readonly sent: string[] = [];
  readonly closeCalls: CloseCall[] = [];
  terminateCalls = 0;
  /** When true, close() acts as if the peer answered at once: CLOSED + `close`. */
  closesOnClose = true;
  /** When true, terminate() sets CLOSED and emits `close`. */
  closesOnTerminate = true;
  /** When true, send callbacks wait in `heldCallbacks` (a slow socket buffer). */
  holdSendCallbacks = false;
  readonly heldCallbacks: Array<(err?: Error) => void> = [];

  send(data: string, cb?: (err?: Error) => void): void {
    this.sent.push(data);
    if (!cb) {
      return;
    }
    if (this.holdSendCallbacks) {
      this.heldCallbacks.push(cb);
      return;
    }
    cb();
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.closesOnClose) {
      this.peerClosed();
      return;
    }
    this.readyState = WebSocket.CLOSING;
  }

  terminate(): void {
    this.terminateCalls += 1;
    if (this.closesOnTerminate) {
      this.peerClosed();
    }
  }

  /** The socket is fully closed (client close, close handshake or terminate). */
  peerClosed(): void {
    if (this.readyState === WebSocket.CLOSED) {
      return;
    }
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}

interface Observed<T> {
  settled: boolean;
  value: T | undefined;
}

function observe<T>(promise: Promise<T>): Observed<T> {
  const state: Observed<T> = { settled: false, value: undefined };
  void promise.then((value) => {
    state.settled = true;
    state.value = value;
  });
  return state;
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function setup(forceCloseGraceMs?: number) {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const drainer = new ConnectionDrainer({
    scheduler,
    clock,
    ...(forceCloseGraceMs !== undefined ? { forceCloseGraceMs } : {}),
  });
  return { clock, scheduler, drainer };
}

function expectOneNotice(socket: FakeSocket): void {
  expect(socket.sent).toHaveLength(1);
  const parsed = ServerJsonEventSchema.parse(JSON.parse(socket.sent[0]!));
  expect(parsed).toEqual({
    type: "error",
    code: "server_shutdown",
    stage: "session",
    message: "The server is restarting. Start a new call.",
    recoverable: false,
  });
  expect(parsed).toEqual(SHUTDOWN_NOTICE);
}

describe("ConnectionDrainer", () => {
  it("counts tracked sockets and removes a socket on its close event", () => {
    const { drainer } = setup();
    const a = new FakeSocket();
    const b = new FakeSocket();

    expect(drainer.openCount).toBe(0);
    expect(drainer.isDraining).toBe(false);
    drainer.track(a);
    drainer.track(b);
    expect(drainer.openCount).toBe(2);

    a.peerClosed();
    expect(drainer.openCount).toBe(1);
    b.peerClosed();
    expect(drainer.openCount).toBe(0);
    expect(drainer.isDraining).toBe(false);
  });

  it("ignores a duplicate track of the same socket", () => {
    const { drainer } = setup();
    const a = new FakeSocket();

    drainer.track(a);
    drainer.track(a);
    expect(drainer.openCount).toBe(1);
    expect(a.listenerCount("close")).toBe(1);

    a.peerClosed();
    expect(drainer.openCount).toBe(0);
  });

  it("ignores a socket that is already CLOSED", () => {
    const { drainer } = setup();
    const a = new FakeSocket();
    a.readyState = WebSocket.CLOSED;

    drainer.track(a);
    expect(drainer.openCount).toBe(0);
    expect(a.listenerCount("close")).toBe(0);
  });

  it("resolves idle at once when no socket is open", async () => {
    const { drainer, scheduler } = setup();

    const result = await drainer.drain(25_000);

    expect(drainer.isDraining).toBe(true);
    expect(result).toEqual<DrainResult>({
      outcome: "idle",
      waitedMs: 0,
      closedByServer: 0,
      terminated: 0,
      unclosed: 0,
    });
    expect(scheduler.liveCount).toBe(0);
  });

  it("resolves idle when all sockets close before the limit, with no send, no close and no live timer", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    const b = new FakeSocket();
    drainer.track(a);
    drainer.track(b);

    const observed = observe(drainer.drain(10_000));
    expect(scheduler.liveCount).toBe(1);

    scheduler.advanceBy(3_000);
    a.peerClosed();
    await flush();
    expect(observed.settled).toBe(false);

    scheduler.advanceBy(1_000);
    b.peerClosed();
    await flush();

    expect(observed.value).toEqual<DrainResult>({
      outcome: "idle",
      waitedMs: 4_000,
      closedByServer: 0,
      terminated: 0,
      unclosed: 0,
    });
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);
    expect(a.closeCalls).toEqual([]);
    expect(b.closeCalls).toEqual([]);
    expect(scheduler.liveCount).toBe(0);
  });

  it("at the limit sends one server_shutdown notice, then closes with 1001 server_shutdown", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    drainer.track(a);

    const observed = observe(drainer.drain(10_000));
    scheduler.advanceBy(9_999);
    await flush();
    expect(a.sent).toEqual([]);
    expect(observed.settled).toBe(false);

    scheduler.advanceBy(1);
    await flush();

    expectOneNotice(a);
    expect(a.closeCalls).toEqual<CloseCall[]>([
      { code: SHUTDOWN_CLOSE_CODE, reason: SHUTDOWN_CLOSE_REASON },
    ]);
    expect(SHUTDOWN_CLOSE_CODE).toBe(1001);
    expect(SHUTDOWN_CLOSE_REASON).toBe("server_shutdown");
    expect(a.terminateCalls).toBe(0);
    expect(observed.value).toEqual<DrainResult>({
      outcome: "deadline",
      waitedMs: 10_000,
      closedByServer: 1,
      terminated: 0,
      unclosed: 0,
    });
    expect(scheduler.liveCount).toBe(0);
  });

  it("closes only after the notice send completes", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    a.holdSendCallbacks = true;
    drainer.track(a);

    const observed = observe(drainer.drain(0));
    expect(a.sent).toHaveLength(1);
    expect(a.closeCalls).toEqual([]);

    a.heldCallbacks.shift()!();
    await flush();

    expect(a.closeCalls).toEqual<CloseCall[]>([
      { code: 1001, reason: "server_shutdown" },
    ]);
    expect(observed.value?.outcome).toBe("deadline");
    expect(scheduler.liveCount).toBe(0);
  });

  it("does not close a socket that the peer closed while the notice was in the send buffer", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    a.holdSendCallbacks = true;
    drainer.track(a);

    const observed = observe(drainer.drain(0));
    a.peerClosed();
    a.heldCallbacks.shift()!(new Error("socket closed"));
    await flush();

    expect(a.closeCalls).toEqual([]);
    expect(observed.value).toEqual<DrainResult>({
      outcome: "deadline",
      waitedMs: 0,
      closedByServer: 1,
      terminated: 0,
      unclosed: 0,
    });
    expect(scheduler.liveCount).toBe(0);
  });

  it("terminates a socket that does not close in forceCloseGraceMs", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    a.closesOnClose = false;
    drainer.track(a);

    const observed = observe(drainer.drain(1_000));
    scheduler.advanceBy(1_000);
    expect(a.closeCalls).toHaveLength(1);
    expect(a.readyState).toBe(WebSocket.CLOSING);

    scheduler.advanceBy(DEFAULT_FORCE_CLOSE_GRACE_MS - 1);
    expect(a.terminateCalls).toBe(0);

    scheduler.advanceBy(1);
    await flush();

    expect(a.terminateCalls).toBe(1);
    expect(observed.value).toEqual<DrainResult>({
      outcome: "deadline",
      waitedMs: 1_000 + DEFAULT_FORCE_CLOSE_GRACE_MS,
      closedByServer: 1,
      terminated: 1,
      unclosed: 0,
    });
    expect(scheduler.liveCount).toBe(0);
  });

  it("resolves with unclosed > 0 after the second grace period, so it cannot hang", async () => {
    const { drainer, scheduler } = setup(500);
    const a = new FakeSocket();
    a.closesOnClose = false;
    a.closesOnTerminate = false;
    drainer.track(a);

    const observed = observe(drainer.drain(1_000));
    scheduler.advanceBy(1_000 + 500 + 499);
    await flush();
    expect(a.terminateCalls).toBe(1);
    expect(observed.settled).toBe(false);

    scheduler.advanceBy(1);
    await flush();

    expect(observed.value).toEqual<DrainResult>({
      outcome: "deadline",
      waitedMs: 2_000,
      closedByServer: 1,
      terminated: 1,
      unclosed: 1,
    });
    expect(drainer.openCount).toBe(1);
    expect(scheduler.liveCount).toBe(0);
  });

  it("forceNow ends the wait at once with outcome forced", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    drainer.track(a);

    const observed = observe(drainer.drain(25_000));
    scheduler.advanceBy(1_000);
    drainer.forceNow();
    await flush();

    expectOneNotice(a);
    expect(a.closeCalls).toHaveLength(1);
    expect(observed.value).toEqual<DrainResult>({
      outcome: "forced",
      waitedMs: 1_000,
      closedByServer: 1,
      terminated: 0,
      unclosed: 0,
    });
    expect(scheduler.liveCount).toBe(0);
  });

  it("forceNow has no effect before the drain, in the close phase or after the end", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    a.closesOnClose = false;
    drainer.track(a);

    drainer.forceNow();
    expect(drainer.isDraining).toBe(false);
    expect(a.sent).toEqual([]);
    expect(scheduler.liveCount).toBe(0);

    const promise = drainer.drain(0);
    expect(a.sent).toHaveLength(1);
    drainer.forceNow();
    expect(a.sent).toHaveLength(1);
    expect(a.closeCalls).toHaveLength(1);

    a.peerClosed();
    const result = await promise;
    expect(result.outcome).toBe("deadline");

    drainer.forceNow();
    expect(a.sent).toHaveLength(1);
    expect(await drainer.drain(0)).toBe(result);
    expect(scheduler.liveCount).toBe(0);
  });

  it("returns the same promise and keeps one timer when drain() is called twice", () => {
    const { drainer, scheduler } = setup();
    drainer.track(new FakeSocket());

    const first = drainer.drain(10_000);
    const second = drainer.drain(1);

    expect(second).toBe(first);
    expect(scheduler.liveCount).toBe(1);
  });

  it("starts the close phase at once when maxDrainMs is 0", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    drainer.track(a);

    const result = await drainer.drain(0);

    expectOneNotice(a);
    expect(result).toEqual<DrainResult>({
      outcome: "deadline",
      waitedMs: 0,
      closedByServer: 1,
      terminated: 0,
      unclosed: 0,
    });
    expect(scheduler.liveCount).toBe(0);
  });

  it("closes at the limit a socket that was tracked during the wait", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    const b = new FakeSocket();
    drainer.track(a);

    const observed = observe(drainer.drain(5_000));
    scheduler.advanceBy(2_000);
    drainer.track(b);
    expect(drainer.openCount).toBe(2);
    expect(b.sent).toEqual([]);

    scheduler.advanceBy(3_000);
    await flush();

    expectOneNotice(a);
    expectOneNotice(b);
    expect(observed.value).toEqual<DrainResult>({
      outcome: "deadline",
      waitedMs: 5_000,
      closedByServer: 2,
      terminated: 0,
      unclosed: 0,
    });
  });

  it("closes at once a socket tracked during the close phase", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    a.closesOnClose = false;
    drainer.track(a);

    const observed = observe(drainer.drain(0));
    const late = new FakeSocket();
    late.closesOnClose = false;
    drainer.track(late);

    expectOneNotice(late);
    expect(late.closeCalls).toEqual<CloseCall[]>([
      { code: 1001, reason: "server_shutdown" },
    ]);

    scheduler.advanceBy(DEFAULT_FORCE_CLOSE_GRACE_MS);
    await flush();

    expect(a.terminateCalls).toBe(1);
    expect(late.terminateCalls).toBe(1);
    expect(observed.value).toEqual<DrainResult>({
      outcome: "deadline",
      waitedMs: DEFAULT_FORCE_CLOSE_GRACE_MS,
      closedByServer: 2,
      terminated: 2,
      unclosed: 0,
    });
  });

  it("closes at once a socket tracked in the terminate phase or after the end", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    a.closesOnClose = false;
    a.closesOnTerminate = false;
    drainer.track(a);

    const observed = observe(drainer.drain(0));
    scheduler.advanceBy(DEFAULT_FORCE_CLOSE_GRACE_MS);
    expect(a.terminateCalls).toBe(1);

    const inTerminatePhase = new FakeSocket();
    drainer.track(inTerminatePhase);
    expectOneNotice(inTerminatePhase);
    expect(inTerminatePhase.closeCalls).toHaveLength(1);
    expect(inTerminatePhase.terminateCalls).toBe(0);

    scheduler.advanceBy(DEFAULT_FORCE_CLOSE_GRACE_MS);
    await flush();
    expect(observed.value?.unclosed).toBe(1);

    const afterEnd = new FakeSocket();
    drainer.track(afterEnd);
    expectOneNotice(afterEnd);
    expect(afterEnd.closeCalls).toEqual<CloseCall[]>([
      { code: 1001, reason: "server_shutdown" },
    ]);
    expect(drainer.openCount).toBe(1);
    expect(scheduler.liveCount).toBe(0);
  });

  it("does not send to a socket that is already CLOSING at the limit", async () => {
    const { drainer, scheduler } = setup();
    const a = new FakeSocket();
    drainer.track(a);
    a.readyState = WebSocket.CLOSING;

    const observed = observe(drainer.drain(1_000));
    scheduler.advanceBy(1_000);

    expect(a.sent).toEqual([]);
    expect(a.closeCalls).toEqual([]);

    a.peerClosed();
    await flush();
    expect(observed.value).toEqual<DrainResult>({
      outcome: "deadline",
      waitedMs: 1_000,
      closedByServer: 1,
      terminated: 0,
      unclosed: 0,
    });
    expect(scheduler.liveCount).toBe(0);
  });

  it("rejects a negative or non-finite drain limit and grace period", () => {
    const { drainer } = setup();
    expect(() => drainer.drain(-1)).toThrow(RangeError);
    expect(() => drainer.drain(Number.NaN)).toThrow(RangeError);
    expect(drainer.isDraining).toBe(false);
    expect(() => setup(-1)).toThrow(RangeError);
    expect(() => setup(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
