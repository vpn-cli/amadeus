// Smart Turn v3.2 audio preparation and inference in a worker thread of node:worker_threads.
// smart-turn-host.ts starts this file with new Worker(file, { workerData }).
//
// Import rules of this file:
// - A worker thread does not get the module loader of Vitest, and the native type stripping of
//   Node.js cannot change a ".js" specifier to a ".ts" file. Thus this file has no static value
//   import of a relative module: each relative import is `import type`.
// - onnxruntime-node and ./smart-turn-features.ts load with a dynamic import, only in the worker.
// - The file uses only TypeScript syntax that Node.js can strip (no enum, no namespace, no parameter property).
//
// Rules of the worker:
// - It loads the model 1 time and compares the tensor names with SMART_TURN_WORKER_TENSORS.
// - It does 1 score request at a time, in the sequence of arrival.
// - On shutdown, it releases the model session and closes its port, so the thread can exit.
import { performance } from "node:perf_hooks";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import type { smartTurnFeatures } from "./smart-turn-features.js";

/** The workerData of a Smart Turn worker thread. */
export interface SmartTurnWorkerData {
  readonly kind: "smart-turn-worker";
  readonly modelPath: string;
}

/**
 * The tensor names and the input shape of the model. They are equal to the pins of
 * smart-turn-files.ts (smart-turn-worker.test.ts compares them). This file cannot import that module.
 */
export const SMART_TURN_WORKER_TENSORS: {
  readonly input: "input_features";
  readonly output: "logits";
  readonly shape: readonly [1, 80, 800];
} = Object.freeze({ input: "input_features", output: "logits", shape: Object.freeze([1, 80, 800] as const) });

/** The session options of the reference code: sequential execution, 1 thread each, all graph optimizations. */
export const SMART_TURN_SESSION_OPTIONS: {
  readonly executionProviders: readonly ["cpu"];
  readonly executionMode: "sequential";
  readonly interOpNumThreads: 1;
  readonly intraOpNumThreads: 1;
  readonly graphOptimizationLevel: "all";
} = Object.freeze({
  executionProviders: Object.freeze(["cpu"] as const),
  executionMode: "sequential",
  interOpNumThreads: 1,
  intraOpNumThreads: 1,
  graphOptimizationLevel: "all",
});

/** The number of float32 values of 1 model input: 80 mel bins * 800 frames. */
const FEATURE_VALUES = SMART_TURN_WORKER_TENSORS.shape[1] * SMART_TURN_WORKER_TENSORS.shape[2];

/** The loaded model. */
export interface SmartTurnRunner {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  /** Gives element 0 of the output logits for 80 * 800 features. */
  run(features: Float32Array): Promise<number>;
  release?(): Promise<void>;
}

/** The part of an ort.InferenceSession that createOnnxSmartTurnRunner uses. */
export interface OrtLikeSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { readonly data: unknown } | undefined>>;
  release?(): Promise<void>;
}

/** The part of the ort.Tensor class that createOnnxSmartTurnRunner uses. */
export type OrtLikeTensorClass = new (type: "float32", data: Float32Array, dims: readonly number[]) => unknown;

/** A message from the host to the worker. */
export type SmartTurnWorkerRequest =
  | { readonly type: "score"; readonly requestId: number; readonly samples: Int16Array }
  | { readonly type: "shutdown" };

/** A message from the worker to the host. */
export type SmartTurnWorkerReply =
  | { readonly type: "ready" }
  | { readonly type: "load_error"; readonly message: string }
  | {
      readonly type: "result";
      readonly requestId: number;
      readonly probability: number;
      /** The time of the audio preparation (the features call), in ms. */
      readonly preparationMs: number;
      /** The time of runner.run, in ms. */
      readonly inferenceMs: number;
    }
  | { readonly type: "error"; readonly requestId: number; readonly message: string };

/** The port of the worker: parentPort in a worker thread, or a fake port in a test. */
export interface SmartTurnWorkerPort {
  postMessage(message: SmartTurnWorkerReply): void;
  on(event: "message", listener: (message: SmartTurnWorkerRequest) => void): unknown;
  close(): void;
}

export interface SmartTurnWorkerDeps {
  /** Loads the model. Default: an onnxruntime-node session with SMART_TURN_SESSION_OPTIONS. */
  readonly loadModel?: (modelPath: string) => Promise<SmartTurnRunner>;
  /** Makes the 80 * 800 features of int16 samples. Default: smartTurnFeatures of smart-turn-features.ts. */
  readonly features?: (samples: Int16Array) => Float32Array;
  /** The clock of the 2 stage times, in ms. Default: performance.now(). */
  readonly now?: () => number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Wraps an ORT-like session and Tensor class as a SmartTurnRunner. */
export function createOnnxSmartTurnRunner(session: OrtLikeSession, TensorClass: OrtLikeTensorClass): SmartTurnRunner {
  const runner: SmartTurnRunner = {
    inputNames: session.inputNames,
    outputNames: session.outputNames,
    async run(features: Float32Array): Promise<number> {
      if (features.length !== FEATURE_VALUES) {
        throw new Error(`Smart Turn features have ${features.length} values, not ${FEATURE_VALUES}.`);
      }
      const input = new TensorClass("float32", features, [...SMART_TURN_WORKER_TENSORS.shape]);
      const outputs = await session.run({ [SMART_TURN_WORKER_TENSORS.input]: input });
      const data = outputs[SMART_TURN_WORKER_TENSORS.output]?.data as ArrayLike<number> | undefined;
      const value = data?.[0];
      if (typeof value !== "number") {
        throw new Error(`The Smart Turn model gave no ${SMART_TURN_WORKER_TENSORS.output} value.`);
      }
      return value;
    },
  };
  const release = session.release;
  if (release !== undefined) {
    return { ...runner, release: () => release.call(session) };
  }
  return runner;
}

async function loadOnnxModel(modelPath: string): Promise<SmartTurnRunner> {
  const ort = (await import("onnxruntime-node")) as typeof import("onnxruntime-node");
  const session = await ort.InferenceSession.create(modelPath, {
    ...SMART_TURN_SESSION_OPTIONS,
    executionProviders: [...SMART_TURN_SESSION_OPTIONS.executionProviders],
  });
  return createOnnxSmartTurnRunner(session as unknown as OrtLikeSession, ort.Tensor as unknown as OrtLikeTensorClass);
}

type FeaturesModule = {
  readonly smartTurnFeatures: typeof smartTurnFeatures;
  readonly pcm16ToFloat32: (pcm: Int16Array) => Float32Array;
};

async function loadDefaultFeatures(): Promise<(samples: Int16Array) => Float32Array> {
  const module = (await import(new URL("./smart-turn-features.ts", import.meta.url).href)) as FeaturesModule;
  return (samples) => module.smartTurnFeatures(module.pcm16ToFloat32(samples));
}

/** Releases the model session. An error of the release is not reported: the worker stops after it. */
async function releaseQuietly(model: SmartTurnRunner): Promise<void> {
  try {
    await model.release?.();
  } catch {
    // The thread exits after the close of its port, and the OS frees the memory of the session.
  }
}

function sameNames(actual: readonly string[], expected: string): boolean {
  return actual.length === 1 && actual[0] === expected;
}

/**
 * Loads the model, then does the requests of the port 1 at a time, in the sequence of arrival.
 * It posts { type: "ready" } after the load. A failed load or other tensor names give 1 load_error
 * reply, and then the worker closes its port. The promise resolves after the load and the reply.
 */
export async function startSmartTurnWorker(
  port: SmartTurnWorkerPort,
  data: SmartTurnWorkerData,
  deps: SmartTurnWorkerDeps = {},
): Promise<void> {
  const now = deps.now ?? (() => performance.now());
  const pending: SmartTurnWorkerRequest[] = [];
  let runner: SmartTurnRunner | null = null;
  let features: ((samples: Int16Array) => Float32Array) | null = null;
  let draining = false;
  let stopping = false;

  const score = async (requestId: number, samples: Int16Array, model: SmartTurnRunner): Promise<void> => {
    const prepareFeatures = features as (samples: Int16Array) => Float32Array;
    try {
      const started = now();
      const input = prepareFeatures(samples);
      const prepared = now();
      const probability = await model.run(input);
      const finished = now();
      port.postMessage({
        type: "result",
        requestId,
        probability,
        preparationMs: prepared - started,
        inferenceMs: finished - prepared,
      });
    } catch (error) {
      port.postMessage({ type: "error", requestId, message: messageOf(error) });
    }
  };

  const drain = async (): Promise<void> => {
    if (draining || runner === null) {
      return;
    }
    const model = runner;
    draining = true;
    let message = pending.shift();
    while (message !== undefined) {
      if (message.type === "score") {
        await score(message.requestId, message.samples, model);
      } else {
        await releaseQuietly(model);
        port.close();
        pending.length = 0;
        return;
      }
      message = pending.shift();
    }
    draining = false;
  };

  port.on("message", (message) => {
    if (stopping) {
      return;
    }
    if (message.type === "shutdown") {
      stopping = true;
    } else if (message.type !== "score") {
      return;
    }
    pending.push(message);
    void drain();
  });

  let loaded: SmartTurnRunner;
  try {
    loaded = await (deps.loadModel ?? loadOnnxModel)(data.modelPath);
    features = deps.features ?? (await loadDefaultFeatures());
  } catch (error) {
    stopping = true;
    port.postMessage({ type: "load_error", message: `The Smart Turn model did not load: ${messageOf(error)}` });
    port.close();
    return;
  }
  const { input, output } = SMART_TURN_WORKER_TENSORS;
  if (!sameNames(loaded.inputNames, input) || !sameNames(loaded.outputNames, output)) {
    stopping = true;
    port.postMessage({
      type: "load_error",
      message:
        `The Smart Turn model has the inputs [${loaded.inputNames.join(", ")}] and the outputs ` +
        `[${loaded.outputNames.join(", ")}], not [${input}] and [${output}].`,
    });
    await releaseQuietly(loaded);
    port.close();
    return;
  }
  runner = loaded;
  port.postMessage({ type: "ready" });
  void drain();
}

// The auto-start: only in a worker thread that smart-turn-host.ts started (not in a Vitest worker thread).
const workerKind = (workerData as { readonly kind?: unknown } | null | undefined)?.kind;
if (!isMainThread && parentPort !== null && workerKind === "smart-turn-worker") {
  void startSmartTurnWorker(parentPort, workerData as SmartTurnWorkerData);
}
