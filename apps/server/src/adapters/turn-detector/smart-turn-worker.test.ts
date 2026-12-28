// In-process tests of the Smart Turn worker code: startSmartTurnWorker runs in the test process on a
// fake port, so the coverage of the test process counts each function. No test needs the real model.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { disableOrtTelemetry } from "../vad/ort-telemetry.js";
import { pcm16ToFloat32, smartTurnFeatures } from "./smart-turn-features.js";
import { SMART_TURN_INPUT_NAME, SMART_TURN_INPUT_SHAPE, SMART_TURN_OUTPUT_NAME } from "./smart-turn-files.js";
import {
  createOnnxSmartTurnRunner,
  type OrtLikeSession,
  type OrtLikeTensorClass,
  SMART_TURN_WORKER_TENSORS,
  type SmartTurnRunner,
  type SmartTurnWorkerPort,
  type SmartTurnWorkerReply,
  type SmartTurnWorkerRequest,
  startSmartTurnWorker,
} from "./smart-turn-worker.js";

class Port {
  readonly replies: SmartTurnWorkerReply[] = [];
  closeCalls = 0;
  #listener: ((message: SmartTurnWorkerRequest) => void) | null = null;

  readonly port: SmartTurnWorkerPort = {
    postMessage: (message) => {
      this.replies.push(message);
    },
    on: (_event, listener) => {
      this.#listener = listener;
    },
    close: () => {
      this.closeCalls += 1;
    },
  };

  send(message: unknown): void {
    this.#listener?.(message as SmartTurnWorkerRequest);
  }
}

const DATA = { kind: "smart-turn-worker", modelPath: "fake.onnx" } as const;

function runner(overrides: Partial<SmartTurnRunner> = {}): SmartTurnRunner {
  return {
    inputNames: ["input_features"],
    outputNames: ["logits"],
    run: () => Promise.resolve(0.5),
    release: () => Promise.resolve(),
    ...overrides,
  };
}

const zeros = (): Float32Array => new Float32Array(64000);

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

class FakeTensor {
  readonly args: unknown[];
  constructor(...args: unknown[]) {
    this.args = args;
  }
}

describe("createOnnxSmartTurnRunner with a fake session and a fake Tensor", () => {
  it("gives element 0 of logits and has the names of the session", async () => {
    const session: OrtLikeSession = {
      inputNames: [SMART_TURN_INPUT_NAME],
      outputNames: [SMART_TURN_OUTPUT_NAME],
      run: () => Promise.resolve({ logits: { data: Float32Array.of(0.125, 0.5) } }),
    };
    const wrapped = createOnnxSmartTurnRunner(session, FakeTensor as unknown as OrtLikeTensorClass);
    expect(await wrapped.run(new Float32Array(64000))).toBe(0.125);
    expect(wrapped.inputNames).toEqual(["input_features"]);
    expect(SMART_TURN_WORKER_TENSORS.shape).toEqual(SMART_TURN_INPUT_SHAPE);
  });

  it("has no release when the session has none", () => {
    const session: OrtLikeSession = { inputNames: [], outputNames: [], run: () => Promise.resolve({}) };
    expect(createOnnxSmartTurnRunner(session, FakeTensor as unknown as OrtLikeTensorClass).release).toBeUndefined();
  });

  it("rejects features of a wrong length, and an output with no logits", async () => {
    let runs = 0;
    const session: OrtLikeSession = {
      inputNames: ["input_features"],
      outputNames: ["logits"],
      run: () => {
        runs += 1;
        return Promise.resolve(runs === 1 ? {} : { logits: { data: new Float32Array(0) } });
      },
    };
    const wrapped = createOnnxSmartTurnRunner(session, FakeTensor as unknown as OrtLikeTensorClass);
    await expect(wrapped.run(new Float32Array(10))).rejects.toThrow("Smart Turn features have 10 values, not 64000.");
    expect(runs).toBe(0);
    await expect(wrapped.run(new Float32Array(64000))).rejects.toThrow("The Smart Turn model gave no logits value.");
    await expect(wrapped.run(new Float32Array(64000))).rejects.toThrow("The Smart Turn model gave no logits value.");
  });
});

describe("startSmartTurnWorker on a fake port", () => {
  it("score requests that come during the load wait, and get replies after ready", async () => {
    const fake = new Port();
    let finishLoad!: (model: SmartTurnRunner) => void;
    const started = startSmartTurnWorker(fake.port, DATA, {
      loadModel: () =>
        new Promise<SmartTurnRunner>((resolve) => {
          finishLoad = resolve;
        }),
      features: zeros,
    });
    fake.send({ type: "score", requestId: 1, samples: new Int16Array(4) });
    await flush();
    expect(fake.replies).toEqual([]);
    finishLoad(runner());
    await started;
    await vi.waitFor(() => expect(fake.replies).toHaveLength(2));
    expect(fake.replies[0]).toEqual({ type: "ready" });
    expect(fake.replies[1]).toMatchObject({ type: "result", requestId: 1, probability: 0.5 });
  });

  it("a shutdown during the load runs after the load: release() and close(), and no score after it", async () => {
    const fake = new Port();
    let releases = 0;
    let finishLoad!: (model: SmartTurnRunner) => void;
    const started = startSmartTurnWorker(fake.port, DATA, {
      loadModel: () =>
        new Promise<SmartTurnRunner>((resolve) => {
          finishLoad = resolve;
        }),
      features: zeros,
    });
    fake.send({ type: "shutdown" });
    fake.send({ type: "score", requestId: 2, samples: new Int16Array(4) });
    finishLoad(
      runner({
        release: () => {
          releases += 1;
          return Promise.resolve();
        },
      }),
    );
    await started;
    await vi.waitFor(() => expect(fake.closeCalls).toBe(1));
    expect(releases).toBe(1);
    expect(fake.replies).toEqual([{ type: "ready" }]);
  });

  it("an unknown message type is ignored", async () => {
    const fake = new Port();
    await startSmartTurnWorker(fake.port, DATA, { loadModel: () => Promise.resolve(runner()), features: zeros });
    fake.send({ type: "stats", requestId: 3 });
    await flush();
    expect(fake.replies).toEqual([{ type: "ready" }]);
    expect(fake.closeCalls).toBe(0);
  });

  it("an error of the features call gives an error reply", async () => {
    const fake = new Port();
    await startSmartTurnWorker(fake.port, DATA, {
      loadModel: () => Promise.resolve(runner()),
      features: () => {
        throw new Error("bad samples");
      },
    });
    fake.send({ type: "score", requestId: 4, samples: new Int16Array(4) });
    await vi.waitFor(() => expect(fake.replies).toHaveLength(2));
    expect(fake.replies[1]).toEqual({ type: "error", requestId: 4, message: "bad samples" });
  });

  it("a rejection that is not an Error gives its text in the reply", async () => {
    const fake = new Port();
    await startSmartTurnWorker(fake.port, DATA, {
      loadModel: () => Promise.resolve(runner({ run: () => Promise.reject("plain text") })),
      features: zeros,
    });
    fake.send({ type: "score", requestId: 5, samples: new Int16Array(4) });
    await vi.waitFor(() => expect(fake.replies).toHaveLength(2));
    expect(fake.replies[1]).toEqual({ type: "error", requestId: 5, message: "plain text" });
  });

  it("a failed release on shutdown or after other tensor names still closes the port", async () => {
    const failing = runner({ release: () => Promise.reject(new Error("release failed")) });
    const fake = new Port();
    await startSmartTurnWorker(fake.port, DATA, { loadModel: () => Promise.resolve(failing), features: zeros });
    fake.send({ type: "shutdown" });
    await vi.waitFor(() => expect(fake.closeCalls).toBe(1));

    const other = new Port();
    await startSmartTurnWorker(other.port, DATA, {
      loadModel: () => Promise.resolve({ ...failing, outputNames: ["logits", "extra"] }),
      features: zeros,
    });
    expect(other.closeCalls).toBe(1);
    expect(other.replies).toHaveLength(1);
    expect(other.replies[0]).toMatchObject({ type: "load_error" });
    expect((other.replies[0] as { message: string }).message).toBe(
      "The Smart Turn model has the inputs [input_features] and the outputs [logits, extra], not [input_features] and [logits].",
    );
  });

  it("a runner with no release closes on shutdown", async () => {
    const fake = new Port();
    const plain: SmartTurnRunner = { inputNames: ["input_features"], outputNames: ["logits"], run: () => Promise.resolve(0.1) };
    await startSmartTurnWorker(fake.port, DATA, { loadModel: () => Promise.resolve(plain), features: zeros });
    fake.send({ type: "shutdown" });
    await vi.waitFor(() => expect(fake.closeCalls).toBe(1));
  });

  it("the default clock gives times of 0 ms or more", async () => {
    const fake = new Port();
    await startSmartTurnWorker(fake.port, DATA, { loadModel: () => Promise.resolve(runner()), features: zeros });
    fake.send({ type: "score", requestId: 6, samples: new Int16Array(4) });
    await vi.waitFor(() => expect(fake.replies).toHaveLength(2));
    const reply = fake.replies[1] as Extract<SmartTurnWorkerReply, { type: "result" }>;
    expect(reply.preparationMs).toBeGreaterThanOrEqual(0);
    expect(reply.inferenceMs).toBeGreaterThanOrEqual(0);
  });

  it("the default features path loads smart-turn-features.ts with a dynamic import and gives the same features", async () => {
    const fake = new Port();
    const seen: Float32Array[] = [];
    await startSmartTurnWorker(fake.port, DATA, {
      loadModel: () =>
        Promise.resolve(
          runner({
            run: (features) => {
              seen.push(features);
              return Promise.resolve(0.9);
            },
          }),
        ),
    });
    const samples = Int16Array.from({ length: 8000 }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / 16000)));
    fake.send({ type: "score", requestId: 7, samples });
    await vi.waitFor(() => expect(fake.replies).toHaveLength(2), { timeout: 20_000 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(smartTurnFeatures(pcm16ToFloat32(samples)));
  }, 30_000);
});

describe("startSmartTurnWorker with the default loadModel", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-worker-default-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("the default loadModel on a garbage file gives load_error and close()", async () => {
    disableOrtTelemetry();
    const file = path.join(dir, "garbage.onnx");
    await writeFile(file, new Uint8Array(64).fill(7));
    const fake = new Port();
    await startSmartTurnWorker(fake.port, { kind: "smart-turn-worker", modelPath: file });
    expect(fake.closeCalls).toBe(1);
    expect(fake.replies).toHaveLength(1);
    expect(fake.replies[0]!.type).toBe("load_error");
    expect((fake.replies[0] as { message: string }).message).toMatch(/^The Smart Turn model did not load: /);
  }, 60_000);
});
