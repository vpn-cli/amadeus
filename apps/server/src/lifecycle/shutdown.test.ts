import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import type { DrainResult } from "./drain.js";
import {
  DEFAULT_CLOSE_TIMEOUT_MS,
  createShutdownHandler,
  loadShutdownDrainMs,
  type ShutdownDrainer,
  type ShutdownHandlerOptions,
} from "./shutdown.js";

const IDLE_RESULT: DrainResult = {
  outcome: "idle",
  waitedMs: 1_200,
  closedByServer: 0,
  terminated: 0,
  unclosed: 0,
};

class FakeDrainer implements ShutdownDrainer {
  readonly drainCalls: number[] = [];
  forceCalls = 0;
  readonly #promise: Promise<DrainResult>;
  #resolve: (result: DrainResult) => void = () => {};
  #reject: (err: unknown) => void = () => {};

  constructor(private readonly events: string[]) {
    this.#promise = new Promise<DrainResult>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
  }

  drain(maxDrainMs: number): Promise<DrainResult> {
    this.events.push("drain");
    this.drainCalls.push(maxDrainMs);
    return this.#promise;
  }

  forceNow(): void {
    this.events.push("forceNow");
    this.forceCalls += 1;
  }

  finish(result: Partial<DrainResult> = {}): void {
    this.#resolve({ ...IDLE_RESULT, ...result });
  }

  fail(err: unknown): void {
    this.#reject(err);
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function setup(
  overrides: Partial<
    Pick<ShutdownHandlerOptions, "closeApp" | "closeTimeoutMs" | "maxDrainMs">
  > = {},
) {
  const events: string[] = [];
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const drainer = new FakeDrainer(events);
  const log = {
    info: vi.fn((_details: Record<string, unknown>, message: string) => {
      events.push(`info:${message}`);
    }),
    warn: vi.fn((_details: Record<string, unknown>, message: string) => {
      events.push(`warn:${message}`);
    }),
    error: vi.fn((_details: Record<string, unknown>, message: string) => {
      events.push(`error:${message}`);
    }),
  };
  const closeApp = vi.fn(
    overrides.closeApp ??
      (async () => {
        events.push("closeApp");
      }),
  );
  const exit = vi.fn((code: number) => {
    events.push(`exit:${code}`);
  });
  const shutdown = createShutdownHandler({
    drainer,
    maxDrainMs: overrides.maxDrainMs ?? 25_000,
    closeApp,
    exit,
    log,
    scheduler,
    ...(overrides.closeTimeoutMs !== undefined
      ? { closeTimeoutMs: overrides.closeTimeoutMs }
      : {}),
  });
  return { events, scheduler, drainer, log, closeApp, exit, shutdown };
}

describe("loadShutdownDrainMs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 0 when SHUTDOWN_DRAIN_MS is unset, empty or blank", () => {
    expect(loadShutdownDrainMs({})).toBe(0);
    expect(loadShutdownDrainMs({ SHUTDOWN_DRAIN_MS: "" })).toBe(0);
    expect(loadShutdownDrainMs({ SHUTDOWN_DRAIN_MS: "  " })).toBe(0);
  });

  it("parses integer values from 0 to 600000", () => {
    expect(loadShutdownDrainMs({ SHUTDOWN_DRAIN_MS: "0" })).toBe(0);
    expect(loadShutdownDrainMs({ SHUTDOWN_DRAIN_MS: "25000" })).toBe(25_000);
    expect(loadShutdownDrainMs({ SHUTDOWN_DRAIN_MS: "600000" })).toBe(600_000);
  });

  it.each(["-1", "1.5", "600001", "abc"])("rejects %s", (value) => {
    expect(() => loadShutdownDrainMs({ SHUTDOWN_DRAIN_MS: value })).toThrow();
  });

  it("reads process.env by default", () => {
    vi.stubEnv("SHUTDOWN_DRAIN_MS", "1234");
    expect(loadShutdownDrainMs()).toBe(1_234);
  });
});

describe("createShutdownHandler", () => {
  it("drains, then closes the app, then exits with 0", async () => {
    const { events, scheduler, drainer, log, closeApp, exit, shutdown } =
      setup();

    const done = shutdown("SIGTERM");
    await flush();

    expect(log.info).toHaveBeenCalledWith(
      { signal: "SIGTERM", maxDrainMs: 25_000 },
      "shutdown_started",
    );
    expect(drainer.drainCalls).toEqual([25_000]);
    expect(closeApp).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    drainer.finish();
    await done;

    expect(log.info).toHaveBeenCalledWith(IDLE_RESULT, "shutdown_drained");
    expect(closeApp).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(events).toEqual([
      "info:shutdown_started",
      "drain",
      "info:shutdown_drained",
      "closeApp",
      "exit:0",
    ]);
    expect(scheduler.liveCount).toBe(0);
  });

  it("a second signal during the drain calls forceNow once; a third signal does nothing", async () => {
    const { events, drainer, log, exit, shutdown } = setup();

    const first = shutdown("SIGTERM");
    await shutdown("SIGINT");
    await shutdown("SIGINT");

    expect(drainer.forceCalls).toBe(1);
    expect(drainer.drainCalls).toHaveLength(1);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith({ signal: "SIGINT" }, "shutdown_forced");

    drainer.finish({ outcome: "forced", closedByServer: 2 });
    await first;

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(events).toEqual([
      "info:shutdown_started",
      "drain",
      "warn:shutdown_forced",
      "forceNow",
      "info:shutdown_drained",
      "closeApp",
      "exit:0",
    ]);
  });

  it("logs shutdown_drained as a warning when sockets stay unclosed", async () => {
    const { drainer, log, exit, shutdown } = setup();

    const done = shutdown("SIGTERM");
    const result: DrainResult = {
      outcome: "deadline",
      waitedMs: 29_000,
      closedByServer: 1,
      terminated: 1,
      unclosed: 1,
    };
    drainer.finish(result);
    await done;

    expect(log.warn).toHaveBeenCalledWith(result, "shutdown_drained");
    expect(log.info).not.toHaveBeenCalledWith(
      expect.anything(),
      "shutdown_drained",
    );
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits with 1 when closeApp rejects", async () => {
    const failure = new Error("close failed");
    const { scheduler, drainer, log, exit, shutdown } = setup({
      closeApp: async () => {
        throw failure;
      },
    });

    const done = shutdown("SIGTERM");
    drainer.finish();
    await done;

    expect(log.error).toHaveBeenCalledWith(
      { err: failure },
      "shutdown_close_failed",
    );
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(scheduler.liveCount).toBe(0);
  });

  it("exits with 1 when closeApp throws synchronously", async () => {
    const failure = new Error("sync close failure");
    const { drainer, log, exit, shutdown } = setup({
      closeApp: () => {
        throw failure;
      },
    });

    const done = shutdown("SIGTERM");
    drainer.finish();
    await done;

    expect(log.error).toHaveBeenCalledWith(
      { err: failure },
      "shutdown_close_failed",
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits with 1 after 5000 virtual ms when closeApp never resolves", async () => {
    const { scheduler, drainer, log, exit, shutdown } = setup({
      closeApp: () => new Promise<void>(() => {}),
    });

    const done = shutdown("SIGTERM");
    drainer.finish();
    await flush();
    expect(exit).not.toHaveBeenCalled();

    scheduler.advanceBy(DEFAULT_CLOSE_TIMEOUT_MS - 1);
    await flush();
    expect(exit).not.toHaveBeenCalled();

    scheduler.advanceBy(1);
    await done;

    expect(DEFAULT_CLOSE_TIMEOUT_MS).toBe(5_000);
    expect(log.error).toHaveBeenCalledWith(
      { closeTimeoutMs: 5_000 },
      "shutdown_close_timeout",
    );
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("calls exit one time only, also when closeApp resolves after the close timeout", async () => {
    let finishClose: () => void = () => {};
    const { scheduler, drainer, exit, shutdown } = setup({
      closeTimeoutMs: 100,
      closeApp: () =>
        new Promise<void>((resolve) => {
          finishClose = resolve;
        }),
    });

    const done = shutdown("SIGTERM");
    drainer.finish();
    await flush();
    scheduler.advanceBy(100);
    await done;
    expect(exit).toHaveBeenCalledWith(1);

    finishClose();
    await flush();
    await shutdown("SIGTERM");
    await shutdown("SIGINT");

    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("ignores a signal that arrives while the app closes", async () => {
    let finishClose: () => void = () => {};
    const { drainer, log, exit, shutdown } = setup({
      closeApp: () =>
        new Promise<void>((resolve) => {
          finishClose = resolve;
        }),
    });

    const done = shutdown("SIGTERM");
    drainer.finish();
    await flush();

    await shutdown("SIGINT");
    expect(drainer.forceCalls).toBe(0);
    expect(log.warn).not.toHaveBeenCalled();

    finishClose();
    await done;
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("still closes the app and exits with 1 when the drain rejects", async () => {
    const failure = new Error("drain failed");
    const { events, drainer, log, closeApp, exit, shutdown } = setup();

    const done = shutdown("SIGTERM");
    drainer.fail(failure);
    await done;

    expect(log.error).toHaveBeenCalledWith(
      { err: failure, signal: "SIGTERM" },
      "shutdown_drain_failed",
    );
    expect(closeApp).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(events).toEqual([
      "info:shutdown_started",
      "drain",
      "error:shutdown_drain_failed",
      "closeApp",
      "exit:1",
    ]);
  });

  it("never rejects and exits with 1 when an unexpected error occurs", async () => {
    const { log, exit, closeApp, shutdown } = setup();
    log.info.mockImplementationOnce(() => {
      throw new Error("log failure");
    });

    await expect(shutdown("SIGTERM")).resolves.toBeUndefined();

    expect(log.error).toHaveBeenCalledWith(
      { err: expect.any(Error), signal: "SIGTERM" },
      "shutdown_failed",
    );
    expect(closeApp).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);

    await shutdown("SIGTERM");
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("never rejects when the error log itself throws", async () => {
    const { log, exit, shutdown } = setup();
    log.info.mockImplementationOnce(() => {
      throw new Error("log failure");
    });
    log.error.mockImplementationOnce(() => {
      throw new Error("error log failure");
    });

    await expect(shutdown("SIGTERM")).resolves.toBeUndefined();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("with no scheduler option, the close limit timer keeps the event loop alive while closeApp runs", async () => {
    // Counts the timers that keep the event loop alive. An unref'd timer does not count.
    const refTimers = (): number =>
      process
        .getActiveResourcesInfo()
        .filter((type) => type === "Timeout").length;
    let duringClose = Number.NaN;
    let afterClose = Number.NaN;
    const drainer = new FakeDrainer([]);
    const exit = vi.fn(() => {
      afterClose = refTimers();
    });
    const shutdown = createShutdownHandler({
      drainer,
      maxDrainMs: 0,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      closeApp: async () => {
        duringClose = refTimers();
      },
      exit,
    });

    const done = shutdown("SIGTERM");
    drainer.finish();
    await done;

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    // closeApp() and exit() run in one chain of microtasks, so no other timer
    // starts or stops between the two counts. The difference is the close limit.
    expect(duringClose - afterClose).toBe(1);
  });
});
