import { describe, expect, it } from "vitest";
import {
  AdapterError,
  type AdapterScheduler,
  type TurnDetectorAdapter,
  type TurnDetectorInput,
} from "../types.js";
import { FakeTurnDetectorAdapter } from "./fake-turn-detector.js";

class TestScheduler implements AdapterScheduler {
  #nowMs = 0;
  #nextId = 1;
  readonly #tasks: Array<{ readonly at: number; readonly id: number; readonly cb: () => void; cancelled: boolean }> = [];

  get pending(): number {
    return this.#tasks.filter((t) => !t.cancelled).length;
  }

  schedule(delayMs: number, callback: () => void): () => void {
    const task = { at: this.#nowMs + delayMs, id: this.#nextId++, cb: callback, cancelled: false };
    this.#tasks.push(task);
    return () => {
      task.cancelled = true;
    };
  }

  advance(ms: number): void {
    const target = this.#nowMs + ms;
    for (;;) {
      const next = this.#tasks
        .filter((t) => !t.cancelled && t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (next === undefined) {
        break;
      }
      this.#nowMs = next.at;
      next.cancelled = true;
      next.cb();
    }
    this.#nowMs = target;
  }
}

const input = (turnId: number, transcript = "hello", silenceMs = 100): TurnDetectorInput => ({
  turnId,
  transcript,
  silenceMs,
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

function track<T>(promise: Promise<T>): { readonly state: () => "pending" | "resolved" | "rejected"; readonly promise: Promise<T> } {
  let state: "pending" | "resolved" | "rejected" = "pending";
  promise.then(
    () => {
      state = "resolved";
    },
    () => {
      state = "rejected";
    },
  );
  return { state: () => state, promise };
}

describe("FakeTurnDetectorAdapter", () => {
  it("implements the TurnDetectorAdapter contract", async () => {
    const adapter: TurnDetectorAdapter = new FakeTurnDetectorAdapter({ scheduler: new TestScheduler() });
    expect(adapter.name).toBe("fake-turn-detector");
    const session = await adapter.open();
    expect(typeof session.startTurn).toBe("function");
    expect(typeof session.push).toBe("function");
    expect(typeof session.score).toBe("function");
    expect(typeof session.close).toBe("function");
  });

  it("sets capabilities.audio from the option, with the default false", () => {
    const scheduler = new TestScheduler();
    expect(new FakeTurnDetectorAdapter({ scheduler }).capabilities).toEqual({ audio: false });
    expect(new FakeTurnDetectorAdapter({ scheduler, audio: true }).capabilities).toEqual({ audio: true });
    expect(new FakeTurnDetectorAdapter({ scheduler, audio: false }).capabilities).toEqual({ audio: false });
  });

  it("gives the scripted result of each score call, then null after the last step", async () => {
    const adapter = new FakeTurnDetectorAdapter({
      scheduler: new TestScheduler(),
      scores: [0.9, null, { score: 0.1 }, {}, 0],
    });
    const session = await adapter.open();
    const signal = new AbortController().signal;
    await expect(session.score(input(1), signal)).resolves.toBe(0.9);
    await expect(session.score(input(1), signal)).resolves.toBeNull();
    await expect(session.score(input(1), signal)).resolves.toBe(0.1);
    await expect(session.score(input(1), signal)).resolves.toBeNull();
    await expect(session.score(input(1), signal)).resolves.toBe(0);
    await expect(session.score(input(1), signal)).resolves.toBeNull();
    await expect(session.score(input(1), signal)).resolves.toBeNull();
  });

  it("shares one script between the sessions of the adapter", async () => {
    const adapter = new FakeTurnDetectorAdapter({ scheduler: new TestScheduler(), scores: [0.2, 0.8] });
    const first = await adapter.open();
    const second = await adapter.open();
    const signal = new AbortController().signal;
    await expect(first.score(input(1), signal)).resolves.toBe(0.2);
    await expect(second.score(input(1), signal)).resolves.toBe(0.8);
    expect(adapter.sessions).toEqual([first, second]);
  });

  it("gives a delayed result only after the scripted delay on the scheduler", async () => {
    const scheduler = new TestScheduler();
    const adapter = new FakeTurnDetectorAdapter({ scheduler, scores: [{ score: 0.75, delayMs: 200 }] });
    const session = await adapter.open();
    const call = track(session.score(input(1), new AbortController().signal));
    await flush();
    expect(call.state()).toBe("pending");
    scheduler.advance(199);
    await flush();
    expect(call.state()).toBe("pending");
    scheduler.advance(1);
    await expect(call.promise).resolves.toBe(0.75);
  });

  it("fails a scripted error step with an AdapterError of the stage vad and the code turn_detector_error", async () => {
    const adapter = new FakeTurnDetectorAdapter({
      scheduler: new TestScheduler(),
      scores: [{ error: "scripted detector failure" }],
    });
    const session = await adapter.open();
    const err = await session.score(input(3), new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect(err).toMatchObject({
      stage: "vad",
      code: "turn_detector_error",
      message: "scripted detector failure",
      retryable: false,
    });
  });

  it("fails a delayed error step after the delay", async () => {
    const scheduler = new TestScheduler();
    const adapter = new FakeTurnDetectorAdapter({ scheduler, scores: [{ error: "late failure", delayMs: 50 }] });
    const session = await adapter.open();
    const call = track(session.score(input(1), new AbortController().signal));
    await flush();
    expect(call.state()).toBe("pending");
    scheduler.advance(50);
    await expect(call.promise).rejects.toMatchObject({ stage: "vad", code: "turn_detector_error", message: "late failure" });
  });

  it("stops a delayed score call promptly when the signal aborts", async () => {
    const scheduler = new TestScheduler();
    const adapter = new FakeTurnDetectorAdapter({ scheduler, scores: [{ score: 0.9, delayMs: 10_000 }] });
    const session = await adapter.open();
    const controller = new AbortController();
    const call = track(session.score(input(1), controller.signal));
    await flush();
    expect(call.state()).toBe("pending");
    expect(scheduler.pending).toBe(1);

    controller.abort();
    await flush();

    expect(call.state()).toBe("rejected");
    const err = await call.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect(err).toMatchObject({ stage: "vad", code: "aborted", retryable: false });
    expect(scheduler.pending).toBe(0);
  });

  it("rejects a score call when the signal is already aborted", async () => {
    const adapter = new FakeTurnDetectorAdapter({ scheduler: new TestScheduler(), scores: [0.9] });
    const session = await adapter.open();
    const controller = new AbortController();
    controller.abort();
    await expect(session.score(input(1), controller.signal)).rejects.toMatchObject({ stage: "vad", code: "aborted" });
  });

  it("records each startTurn, push, score and close call", async () => {
    const adapter = new FakeTurnDetectorAdapter({ scheduler: new TestScheduler(), audio: true });
    const session = await adapter.open();
    const frame = new Uint8Array(640).fill(7);

    session.startTurn(4);
    session.push(frame);
    frame.fill(0);
    session.push(new Uint8Array(640).fill(1));
    await session.score(input(4, "my order number is", 320), new AbortController().signal);
    session.startTurn(5);
    await session.close();
    await session.close();

    expect(session.startedTurnIds).toEqual([4, 5]);
    expect(session.pushedFrames).toHaveLength(2);
    expect(session.pushedFrames[0]).toEqual(new Uint8Array(640).fill(7));
    expect(session.pushedFrames[1]).toEqual(new Uint8Array(640).fill(1));
    expect(session.scoreInputs).toEqual([{ turnId: 4, transcript: "my order number is", silenceMs: 320 }]);
    expect(session.closeCount).toBe(2);
    expect(session.closed).toBe(true);
  });

  it("fails a score call after close with an AdapterError of the stage vad and the code turn_detector_error", async () => {
    const adapter = new FakeTurnDetectorAdapter({ scheduler: new TestScheduler(), scores: [0.9] });
    const session = await adapter.open();
    expect(session.closed).toBe(false);
    await session.close();
    await expect(session.score(input(1), new AbortController().signal)).rejects.toMatchObject({
      stage: "vad",
      code: "turn_detector_error",
    });
  });

  it("fails an open call with the scripted open error, then opens", async () => {
    const openError = new AdapterError({
      stage: "vad",
      code: "turn_detector_error",
      message: "open failed",
      retryable: false,
    });
    const adapter = new FakeTurnDetectorAdapter({ scheduler: new TestScheduler(), openErrors: [openError, null] });
    await expect(adapter.open()).rejects.toBe(openError);
    const session = await adapter.open();
    expect(adapter.sessions).toEqual([session]);
    await expect(adapter.open()).resolves.toBeDefined();
    expect(adapter.sessions).toHaveLength(2);
  });
});
