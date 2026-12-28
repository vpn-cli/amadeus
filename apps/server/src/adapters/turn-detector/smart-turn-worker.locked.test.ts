// Locked test of subtask S3 (run 20261228-1511-smartturn). The verifier wrote it before the code.
// The worker code runs in the test process on a fake port: the load of the model, the check of the
// tensor names, 1 score request at a time, the times of the 2 stages, errors and shutdown.
// No test needs the real model.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { disableOrtTelemetry } from "../vad/ort-telemetry.js";
import { SMART_TURN_INPUT_NAME, SMART_TURN_INPUT_SHAPE, SMART_TURN_OUTPUT_NAME } from "./smart-turn-files.js";
import {
  createOnnxSmartTurnRunner,
  SMART_TURN_SESSION_OPTIONS,
  SMART_TURN_WORKER_TENSORS,
  type SmartTurnRunner,
  type SmartTurnWorkerData,
  type SmartTurnWorkerPort,
  startSmartTurnWorker,
} from "./smart-turn-worker.js";

interface Reply {
  readonly type: string;
  readonly requestId?: number;
  readonly probability?: number;
  readonly preparationMs?: number;
  readonly inferenceMs?: number;
  readonly message?: unknown;
}

/** A fake port. send() gives a request to the worker, as the host does. */
class FakePort {
  readonly replies: Reply[] = [];
  closeCalls = 0;
  #listener: ((message: unknown) => void) | null = null;

  postMessage(message: unknown): void {
    this.replies.push(message as Reply);
  }

  on(event: string, listener: (message: unknown) => void): this {
    if (event === "message") this.#listener = listener;
    return this;
  }

  close(): void {
    this.closeCalls += 1;
  }

  send(message: unknown): void {
    if (this.#listener === null) throw new Error("the worker has no message listener");
    this.#listener(message);
  }

  get port(): SmartTurnWorkerPort {
    return this as unknown as SmartTurnWorkerPort;
  }
}

const DATA: SmartTurnWorkerData = { kind: "smart-turn-worker", modelPath: "D:/fake/smart-turn.onnx" };

function deferred<T>(): { readonly promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function runner(overrides: Partial<SmartTurnRunner> = {}): SmartTurnRunner & { readonly runs: Float32Array[]; releaseCalls: number } {
  const state = {
    inputNames: ["input_features"],
    outputNames: ["logits"],
    runs: [] as Float32Array[],
    releaseCalls: 0,
    run: (features: Float32Array): Promise<number> => {
      state.runs.push(features);
      return Promise.resolve(0.75);
    },
    release: (): Promise<void> => {
      state.releaseCalls += 1;
      return Promise.resolve();
    },
    ...overrides,
  };
  return state;
}

const score = (requestId: number, length = 320): { type: "score"; requestId: number; samples: Int16Array } => ({
  type: "score",
  requestId,
  samples: new Int16Array(length),
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("smart-turn-worker constants", () => {
  it("SMART_TURN_WORKER_TENSORS is equal to the pins of smart-turn-files.ts", () => {
    expect(SMART_TURN_WORKER_TENSORS.input).toBe(SMART_TURN_INPUT_NAME);
    expect(SMART_TURN_WORKER_TENSORS.output).toBe(SMART_TURN_OUTPUT_NAME);
    expect([...SMART_TURN_WORKER_TENSORS.shape]).toEqual([...SMART_TURN_INPUT_SHAPE]);
    expect(SMART_TURN_WORKER_TENSORS).toEqual({ input: "input_features", output: "logits", shape: [1, 80, 800] });
  });

  it("SMART_TURN_SESSION_OPTIONS has the 5 options of the plan", () => {
    expect(SMART_TURN_SESSION_OPTIONS).toEqual({
      executionProviders: ["cpu"],
      executionMode: "sequential",
      interOpNumThreads: 1,
      intraOpNumThreads: 1,
      graphOptimizationLevel: "all",
    });
  });
});

describe("createOnnxSmartTurnRunner", () => {
  it("feeds 1 float32 tensor [1, 80, 800] as input_features and gives element 0 of logits", async () => {
    const made: { type: unknown; data: unknown; dims: unknown }[] = [];
    class FakeTensor {
      constructor(type: unknown, data: unknown, dims: unknown) {
        made.push({ type, data, dims });
      }
    }
    const feeds: Record<string, unknown>[] = [];
    let releaseCalls = 0;
    const session = {
      inputNames: ["input_features"],
      outputNames: ["logits"],
      run: (input: Record<string, unknown>) => {
        feeds.push(input);
        return Promise.resolve({ logits: { data: Float32Array.of(0.625, 0.1) } });
      },
      release: () => {
        releaseCalls += 1;
        return Promise.resolve();
      },
    };
    const wrapped = createOnnxSmartTurnRunner(session as never, FakeTensor as never);
    expect([...wrapped.inputNames]).toEqual(["input_features"]);
    expect([...wrapped.outputNames]).toEqual(["logits"]);
    const features = new Float32Array(64000).fill(0.5);
    await expect(wrapped.run(features)).resolves.toBeCloseTo(0.625, 6);
    expect(feeds).toHaveLength(1);
    expect(Object.keys(feeds[0]!)).toEqual(["input_features"]);
    expect(feeds[0]!.input_features).toBeInstanceOf(FakeTensor);
    expect(made).toHaveLength(1);
    expect(made[0]!.type).toBe("float32");
    expect(made[0]!.data).toBe(features);
    expect([...(made[0]!.dims as readonly number[])]).toEqual([1, 80, 800]);
    await wrapped.release?.();
    expect(releaseCalls).toBe(1);
  });
});

describe("startSmartTurnWorker", () => {
  it("loads the model of workerData 1 time, posts ready, and replies with the probability and the times of the 2 stages", async () => {
    // A virtual clock: the features call takes `steps.features` ms, and runner.run takes `steps.run` ms.
    let clock = 100;
    const steps = { features: 7, run: 11 };
    const fake = new FakePort();
    const model = runner({
      run: (features: Float32Array) => {
        model.runs.push(features);
        clock += steps.run;
        return Promise.resolve(0.75);
      },
    });
    const loads: string[] = [];
    const featureCalls: Int16Array[] = [];
    await startSmartTurnWorker(fake.port, DATA, {
      loadModel: (modelPath) => {
        loads.push(modelPath);
        return Promise.resolve(model);
      },
      features: (samples) => {
        featureCalls.push(samples);
        clock += steps.features;
        return new Float32Array(64000);
      },
      now: () => clock,
    });
    await flush();
    expect(loads).toEqual([DATA.modelPath]);
    expect(fake.replies).toEqual([{ type: "ready" }]);

    fake.send(score(7));
    await vi.waitFor(() => expect(fake.replies).toHaveLength(2));
    expect(featureCalls).toHaveLength(1);
    expect(model.runs).toHaveLength(1);
    expect(fake.replies[1]).toEqual({ type: "result", requestId: 7, probability: 0.75, preparationMs: 7, inferenceMs: 11 });

    steps.features = 2;
    steps.run = 3;
    fake.send(score(8));
    await vi.waitFor(() => expect(fake.replies).toHaveLength(3));
    expect(fake.replies[2]).toEqual({ type: "result", requestId: 8, probability: 0.75, preparationMs: 2, inferenceMs: 3 });
    expect(loads).toHaveLength(1);
    expect(fake.closeCalls).toBe(0);
  });

  it("handles 1 score request at a time", async () => {
    const fake = new FakePort();
    const pending: { readonly d: ReturnType<typeof deferred<number>> }[] = [];
    const model = runner({
      run: () => {
        const d = deferred<number>();
        pending.push({ d });
        return d.promise;
      },
    });
    await startSmartTurnWorker(fake.port, DATA, { loadModel: () => Promise.resolve(model), features: () => new Float32Array(64000) });
    fake.send(score(1));
    fake.send(score(2));
    fake.send(score(3));
    await flush();
    expect(pending).toHaveLength(1);
    pending[0]!.d.resolve(0.1);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await flush();
    expect(pending).toHaveLength(2);
    pending[1]!.d.resolve(0.2);
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    pending[2]!.d.resolve(0.3);
    await vi.waitFor(() => expect(fake.replies.filter((r) => r.type === "result")).toHaveLength(3));
    const results = fake.replies.filter((r) => r.type === "result");
    expect(results.map((r) => [r.requestId, r.probability])).toEqual([
      [1, 0.1],
      [2, 0.2],
      [3, 0.3],
    ]);
  });

  it("an inference error gives an error reply with the requestId and a message, and the next request runs", async () => {
    const fake = new FakePort();
    let calls = 0;
    const model = runner({
      run: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("inference failed")) : Promise.resolve(0.4);
      },
    });
    await startSmartTurnWorker(fake.port, DATA, { loadModel: () => Promise.resolve(model), features: () => new Float32Array(64000) });
    fake.send(score(11));
    fake.send(score(12));
    await vi.waitFor(() => expect(fake.replies).toHaveLength(3));
    expect(fake.replies[1]).toMatchObject({ type: "error", requestId: 11 });
    expect(typeof fake.replies[1]!.message).toBe("string");
    expect(String(fake.replies[1]!.message)).toContain("inference failed");
    expect(fake.replies[2]).toMatchObject({ type: "result", requestId: 12, probability: 0.4 });
    expect(fake.closeCalls).toBe(0);
  });

  it.each([
    ["an input name", { inputNames: ["input_values"] }],
    ["an output name", { outputNames: ["probability"] }],
    ["2 input names", { inputNames: ["input_features", "attention_mask"] }],
  ])("other tensor names (%s) give load_error, then release() and close()", async (_name, names) => {
    const fake = new FakePort();
    const model = runner(names);
    await startSmartTurnWorker(fake.port, DATA, { loadModel: () => Promise.resolve(model), features: () => new Float32Array(64000) });
    await flush();
    expect(fake.replies).toHaveLength(1);
    expect(fake.replies[0]!.type).toBe("load_error");
    expect(typeof fake.replies[0]!.message).toBe("string");
    expect(model.releaseCalls).toBe(1);
    expect(fake.closeCalls).toBe(1);
  });

  it("a load failure gives load_error with the message and close(), and no ready reply", async () => {
    const fake = new FakePort();
    await startSmartTurnWorker(fake.port, DATA, {
      loadModel: () => Promise.reject(new Error("bad model bytes")),
      features: () => new Float32Array(64000),
    });
    await flush();
    expect(fake.replies).toHaveLength(1);
    expect(fake.replies[0]!.type).toBe("load_error");
    expect(String(fake.replies[0]!.message)).toContain("bad model bytes");
    expect(fake.closeCalls).toBe(1);
  });

  it("shutdown calls release() and close()", async () => {
    const fake = new FakePort();
    const model = runner();
    await startSmartTurnWorker(fake.port, DATA, { loadModel: () => Promise.resolve(model), features: () => new Float32Array(64000) });
    fake.send({ type: "shutdown" });
    await vi.waitFor(() => expect(fake.closeCalls).toBe(1));
    expect(model.releaseCalls).toBe(1);
    expect(fake.replies.filter((r) => r.type === "result")).toHaveLength(0);
  });

  it("the default features path loads smart-turn-features.ts with a dynamic import: 64000 values, -1.5 for silence", async () => {
    const fake = new FakePort();
    const model = runner();
    await startSmartTurnWorker(fake.port, DATA, { loadModel: () => Promise.resolve(model) });
    await vi.waitFor(() => expect(fake.replies).toEqual([{ type: "ready" }]));
    fake.send(score(21, 16000));
    await vi.waitFor(() => expect(fake.replies).toHaveLength(2), { timeout: 20_000 });
    expect(fake.replies[1]).toMatchObject({ type: "result", requestId: 21, probability: 0.75 });
    expect(model.runs).toHaveLength(1);
    const features = model.runs[0]!;
    expect(features).toBeInstanceOf(Float32Array);
    expect(features.length).toBe(64000);
    expect(features[0]).toBeCloseTo(-1.5, 6);
    expect(features[63999]).toBeCloseTo(-1.5, 6);
  }, 30_000);
});

describe("startSmartTurnWorker with the default loadModel", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-worker-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("a garbage model file gives load_error and close()", async () => {
    disableOrtTelemetry();
    const file = path.join(dir, "garbage.onnx");
    await writeFile(file, new TextEncoder().encode("this is not an ONNX model"));
    const fake = new FakePort();
    await startSmartTurnWorker(fake.port, { kind: "smart-turn-worker", modelPath: file });
    await vi.waitFor(() => expect(fake.closeCalls).toBe(1), { timeout: 30_000 });
    expect(fake.replies).toHaveLength(1);
    expect(fake.replies[0]!.type).toBe("load_error");
    expect(typeof fake.replies[0]!.message).toBe("string");
  }, 60_000);
});
