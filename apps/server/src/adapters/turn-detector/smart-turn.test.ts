// Tests of the Smart Turn adapter and its session with the real host and the fake workers of
// fakes/fake-smart-turn-worker.ts. No test needs the real model, so all tests run in CI.
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSmartTurnWorkers, type FakeSmartTurnWorkers } from "../fakes/fake-smart-turn-worker.js";
import { AdapterError, type TurnDetectorInput, type TurnDetectorSession } from "../types.js";
import { SmartTurnWorkerHost } from "./smart-turn-host.js";
import { createOnnxSmartTurnRunner, type OrtLikeSession, type OrtLikeTensorClass } from "./smart-turn-worker.js";
import { SMART_TURN_ADAPTER_NAME, SMART_TURN_OPEN_TIMEOUT_MS, SmartTurnTurnDetectorAdapter, SmartTurnTurnDetectorSession } from "./smart-turn.js";

let dir: string;
let modelPath: string;
let expected: { readonly bytes: number; readonly sha256: string };

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-adapter-"));
  const bytes = new TextEncoder().encode("a fake Smart Turn model file for the adapter tests");
  modelPath = path.join(dir, "fake-model.onnx");
  await writeFile(modelPath, bytes);
  expected = { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Setup {
  readonly host: SmartTurnWorkerHost;
  readonly workers: FakeSmartTurnWorkers;
  readonly featureCalls: Int16Array[];
}

function setup(options: Parameters<typeof createFakeSmartTurnWorkers>[0] = {}): Setup {
  const featureCalls: Int16Array[] = [];
  const workers = createFakeSmartTurnWorkers({
    features: (samples) => {
      featureCalls.push(samples);
      return new Float32Array(80 * 800);
    },
    ...options,
  });
  const host = new SmartTurnWorkerHost({ modelPath, expected, env: {}, closeTimeoutMs: 50, createWorker: workers.createWorker });
  return { host, workers, featureCalls };
}

async function open(host: SmartTurnWorkerHost): Promise<SmartTurnTurnDetectorSession> {
  const session = await new SmartTurnTurnDetectorAdapter({ host }).open();
  expect(session).toBeInstanceOf(SmartTurnTurnDetectorSession);
  return session as SmartTurnTurnDetectorSession;
}

/** One 640 B PCM16LE frame: sample j has the value first + j. */
function frame(first: number): Uint8Array {
  const bytes = new Uint8Array(640);
  const view = new DataView(bytes.buffer);
  for (let j = 0; j < 320; j += 1) view.setInt16(2 * j, (first + j) % 32768, true);
  return bytes;
}

const input = (turnId: number): TurnDetectorInput => ({ turnId, transcript: "", silenceMs: 0 });

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("The promise did not reject.");
    },
    (error: unknown) => error,
  );
}

describe("SmartTurnTurnDetectorAdapter with fake workers", () => {
  it('has the name "smart-turn" and capabilities.audio true', () => {
    const adapter = new SmartTurnTurnDetectorAdapter({ host: setup().host });
    expect(adapter.name).toBe(SMART_TURN_ADAPTER_NAME);
    expect(adapter.capabilities).toEqual({ audio: true });
    expect(Object.isFrozen(adapter.capabilities)).toBe(true);
  });

  it("open rejects with turn_detector_error when the host cannot start", async () => {
    const workers = createFakeSmartTurnWorkers();
    const host = new SmartTurnWorkerHost({
      modelPath: path.join(dir, "absent.onnx"),
      expected,
      env: {},
      createWorker: workers.createWorker,
    });
    const error = await errorOf(new SmartTurnTurnDetectorAdapter({ host }).open());
    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ stage: "vad", code: "turn_detector_error" });
    expect(workers.handles).toHaveLength(0);
  });
});

/** Lets the microtasks and the I/O callbacks run. It uses no timer, because setTimeout is fake here. */
async function flush(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Waits until the host has examined the model file (real I/O) and started its first worker. */
async function workerStarted(workers: FakeSmartTurnWorkers): Promise<void> {
  for (let i = 0; i < 20_000 && workers.handles.length === 0; i += 1) await flush(1);
  expect(workers.handles).toHaveLength(1);
}

interface OpenState {
  state: "pending" | "resolved" | "rejected";
  session?: TurnDetectorSession;
  error?: unknown;
}

/** Starts open() and records its end, so that a test can see that it is pending. */
function startOpen(host: SmartTurnWorkerHost): OpenState {
  const opening: OpenState = { state: "pending" };
  new SmartTurnTurnDetectorAdapter({ host }).open().then(
    (session) => {
      opening.state = "resolved";
      opening.session = session;
    },
    (error: unknown) => {
      opening.state = "rejected";
      opening.error = error;
    },
  );
  return opening;
}

describe("SmartTurnTurnDetectorAdapter open limit", () => {
  let host: SmartTurnWorkerHost | null = null;

  /** The setup of a host that afterEach closes. */
  function limitSetup(load: () => Promise<void>): { readonly host: SmartTurnWorkerHost; readonly workers: FakeSmartTurnWorkers } {
    const made = setup({ load });
    host = made.host;
    return made;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await host?.close();
    host = null;
  });

  it("open waits 5000 ms for a worker that never loads, then rejects with turn_detector_error", async () => {
    expect(SMART_TURN_OPEN_TIMEOUT_MS).toBe(5000);
    const { host: hungHost, workers } = limitSetup(() => new Promise<void>(() => undefined));
    const opening = startOpen(hungHost);
    await workerStarted(workers);

    await vi.advanceTimersByTimeAsync(4999);
    await flush();
    expect(opening.state).toBe("pending");

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(opening.state).toBe("rejected");
    expect(opening.error).toBeInstanceOf(AdapterError);
    expect(opening.error).toMatchObject({
      stage: "vad",
      code: "turn_detector_error",
      message: "The Smart Turn detector did not open in 5000 ms.",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("an open that resolves clears its timer", async () => {
    let endLoad!: () => void;
    const { host: slowHost, workers } = limitSetup(() => new Promise<void>((resolve) => { endLoad = resolve; }));
    const opening = startOpen(slowHost);
    await workerStarted(workers);
    await vi.advanceTimersByTimeAsync(4999);
    expect(vi.getTimerCount()).toBe(1);

    endLoad();
    await flush();
    expect(opening.state).toBe("resolved");
    expect(opening.session).toBeInstanceOf(SmartTurnTurnDetectorSession);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("an open whose ready() rejects gives the error of the host and clears its timer", async () => {
    let failLoad!: (error: Error) => void;
    const { host: failedHost, workers } = limitSetup(() => new Promise<void>((_resolve, reject) => { failLoad = reject; }));
    const opening = startOpen(failedHost);
    await workerStarted(workers);
    expect(vi.getTimerCount()).toBe(1);

    failLoad(new Error("bad model"));
    await flush();
    expect(opening.state).toBe("rejected");
    expect(opening.error).toMatchObject({
      stage: "vad",
      code: "turn_detector_error",
      message: "The Smart Turn model did not load: bad model",
    });
    // The same error object as ready() of the host.
    expect(opening.error).toBe(await errorOf(failedHost.ready()));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a load that ends after the limit serves a later open with the same worker", async () => {
    let endLoad!: () => void;
    const { host: lateHost, workers } = limitSetup(() => new Promise<void>((resolve) => { endLoad = resolve; }));
    const late = startOpen(lateHost);
    await workerStarted(workers);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(late.state).toBe("rejected");

    endLoad();
    await flush();
    // The open that failed gets no session.
    expect(late.state).toBe("rejected");
    expect(late.session).toBeUndefined();

    const next = startOpen(lateHost);
    await flush();
    expect(next.state).toBe("resolved");
    const session = next.session as SmartTurnTurnDetectorSession;
    session.startTurn(1);
    session.push(frame(0));
    expect(await session.score(input(1), new AbortController().signal)).toBe(0.75);
    expect(lateHost.stats.workerStarts).toBe(1);
    expect(workers.handles).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("SmartTurnTurnDetectorSession samples", () => {
  it("startTurn clears the samples of a different turn and keeps the samples of the same turn", async () => {
    const { host } = setup();
    const session = await open(host);
    session.startTurn(7);
    session.push(frame(0));
    session.push(frame(320));
    expect(session.sampleCount).toBe(640);
    expect(session.samples()[639]).toBe(639);
    session.startTurn(7);
    expect(session.sampleCount).toBe(640);
    session.push(frame(500));
    expect(session.sampleCount).toBe(960);
    expect([session.samples()[639], session.samples()[640]]).toEqual([639, 500]);
    session.startTurn(8);
    expect(session.sampleCount).toBe(0);
    expect(session.samples()).toHaveLength(0);
    session.push(frame(1000));
    expect([...session.samples().slice(0, 2)]).toEqual([1000, 1001]);
    session.startTurn(7);
    expect(session.sampleCount).toBe(0);
    await host.close();
  });

  it("the ring keeps the last 128000 samples", async () => {
    const { host } = setup();
    const session = await open(host);
    session.startTurn(1);
    // 500 frames are 160000 samples: the first 32000 samples (100 frames) are gone.
    for (let i = 0; i < 500; i += 1) session.push(frame(i));
    expect(session.sampleCount).toBe(128000);
    const samples = session.samples();
    expect(samples).toHaveLength(128000);
    expect(samples[0]).toBe(100);
    expect(samples[319]).toBe(100 + 319);
    expect(samples[320]).toBe(101);
    expect(samples[127999]).toBe(499 + 319);
    // The ring is in time order at each point: 1 more frame moves the window by 320 samples.
    session.push(frame(9000));
    const moved = session.samples();
    expect(moved[0]).toBe(101);
    expect(moved[127999]).toBe(9319);
    await host.close();
  });

  it("push reads a frame at an odd byte offset of a larger buffer as PCM16LE", async () => {
    const { host } = setup();
    const session = await open(host);
    session.startTurn(1);
    const big = new Uint8Array(641);
    big.set(frame(0), 1);
    const view = new DataView(big.buffer, 1);
    view.setInt16(0, -1234, true);
    session.push(big.subarray(1));
    expect(session.samples()[0]).toBe(-1234);
    await host.close();
  });

  it("push does no feature work and posts no message", async () => {
    const { host, workers, featureCalls } = setup();
    const session = await open(host);
    const handle = workers.handles[0]!;
    const postedBefore = handle.posted.length;
    session.startTurn(1);
    for (let i = 0; i < 450; i += 1) session.push(frame(i));
    expect(featureCalls).toHaveLength(0);
    expect(handle.posted).toHaveLength(postedBefore);
    expect(host.stats).toMatchObject({ queued: 0, running: false });
    await host.close();
  });

  it("push of a frame that is not 640 B throws turn_detector_error", async () => {
    const { host } = setup();
    const session = await open(host);
    session.startTurn(1);
    expect(() => session.push(new Uint8Array(639))).toThrow(AdapterError);
    expect(() => session.push(new Uint8Array(1280))).toThrow("A Smart Turn frame has 1280 bytes, not 640 bytes.");
    expect(session.sampleCount).toBe(0);
    await host.close();
  });
});

describe("SmartTurnTurnDetectorSession score", () => {
  it("score gives element 0 of logits and ignores transcript and silenceMs", async () => {
    const feeds: Record<string, unknown>[] = [];
    const session: OrtLikeSession = {
      inputNames: ["input_features"],
      outputNames: ["logits"],
      run: (feed) => {
        feeds.push(feed);
        return Promise.resolve({ logits: { data: Float32Array.of(0.375, 0.875) } });
      },
    };
    class FakeTensor {
      constructor(
        readonly type: string,
        readonly data: Float32Array,
        readonly dims: readonly number[],
      ) {}
    }
    const runner = createOnnxSmartTurnRunner(session, FakeTensor as unknown as OrtLikeTensorClass);
    const { host } = setup({ runner });
    const detector = await open(host);
    detector.startTurn(1);
    detector.push(frame(0));
    const guarded = {
      turnId: 1,
      get transcript(): string {
        throw new Error("score() read the transcript");
      },
      get silenceMs(): number {
        throw new Error("score() read silenceMs");
      },
    } as TurnDetectorInput;
    expect(await detector.score(guarded, new AbortController().signal)).toBe(0.375);
    expect(feeds).toHaveLength(1);
    expect(feeds[0]!.input_features).toBeInstanceOf(FakeTensor);
    await host.close();
  });

  it("score gives null with no sample and posts no message", async () => {
    const { host, workers } = setup();
    const session = await open(host);
    session.startTurn(1);
    expect(await session.score(input(1), new AbortController().signal)).toBeNull();
    expect(workers.handles[0]!.posted.filter((m) => m.type === "score")).toHaveLength(0);
    await host.close();
  });

  it("score sends the samples of the time of the call, and lastResult keeps the result of the worker", async () => {
    const { host, workers } = setup();
    const session = await open(host);
    session.startTurn(1);
    session.push(frame(5));
    const pending = session.score(input(1), new AbortController().signal);
    session.push(frame(6));
    const probability = await pending;
    expect(probability).toBe(0.75);
    const posted = workers.handles[0]!.posted.filter((m) => m.type === "score");
    expect(posted).toHaveLength(1);
    expect((posted[0] as { samples: Int16Array }).samples).toHaveLength(320);
    expect(session.lastResult?.probability).toBe(0.75);
    expect(session.lastResult?.preparationMs).toBeGreaterThanOrEqual(0);
    expect(session.lastResult?.inferenceMs).toBeGreaterThanOrEqual(0);
    await host.close();
  });

  it("after close, push does nothing and score rejects with turn_detector_error", async () => {
    const { host, workers } = setup();
    const session = await open(host);
    session.startTurn(1);
    session.push(frame(0));
    await session.close();
    expect(session.sampleCount).toBe(0);
    session.push(frame(1));
    expect(session.sampleCount).toBe(0);
    const error = await errorOf(session.score(input(1), new AbortController().signal));
    expect(error).toMatchObject({ stage: "vad", code: "turn_detector_error", message: "The Smart Turn session is closed." });
    // The close of a session does not stop the shared worker.
    expect(host.stats.workerAlive).toBe(true);
    expect(workers.handles[0]!.posted.filter((m) => m.type === "shutdown")).toHaveLength(0);
    await host.close();
  });

  it("an aborted signal rejects with the code aborted before the host is called", async () => {
    const { host, workers } = setup();
    const session = await open(host);
    session.startTurn(1);
    session.push(frame(0));
    const controller = new AbortController();
    controller.abort();
    expect(await errorOf(session.score(input(1), controller.signal))).toMatchObject({ stage: "vad", code: "aborted" });
    expect(workers.handles[0]!.posted.filter((m) => m.type === "score")).toHaveLength(0);
    await host.close();
  });
});
