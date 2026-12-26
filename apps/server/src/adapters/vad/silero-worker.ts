// Silero VAD v6.3 inference in a worker thread of node:worker_threads.
// silero-pool.ts starts this file with new Worker(file, { workerData }).
// A worker thread does not get the module loader of Vitest, so this file has no relative import.
// It imports only node: modules and onnxruntime-node, and it defines its own types.
// It uses only TypeScript syntax that Node.js can strip (no enum, no namespace, no parameter property).
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import * as ort from "onnxruntime-node";

const SAMPLE_RATE = 16_000;
const WINDOW_SAMPLES = 512;
const CONTEXT_SAMPLES = 64;
const STATE_SIZE = 2 * 1 * 128;

/** The workerData of a Silero worker thread. */
export interface SileroWorkerData {
  readonly kind: "silero-vad-worker";
  readonly modelPath: string;
}

/** A message from the pool to the worker. */
export type SileroWorkerRequest =
  | {
      readonly type: "infer";
      readonly requestId: number;
      readonly sessionId: number;
      readonly window: Float32Array;
    }
  | { readonly type: "reset"; readonly sessionId: number }
  | { readonly type: "close"; readonly sessionId: number }
  | { readonly type: "stats"; readonly requestId: number }
  | { readonly type: "shutdown" };

/** A message from the worker to the pool. */
export type SileroWorkerReply =
  | { readonly type: "ready" }
  | { readonly type: "result"; readonly requestId: number; readonly probability: number }
  | {
      readonly type: "error";
      readonly requestId: number;
      readonly code: "vad_inference_error" | "vad_unexpected_output";
      readonly message: string;
    }
  | { readonly type: "stats"; readonly requestId: number; readonly sessions: number };

/** The port of the worker: parentPort in a worker thread, or a fake port in a test. */
export interface SileroWorkerPort {
  on(event: "message", listener: (message: SileroWorkerRequest) => void): unknown;
  postMessage(message: SileroWorkerReply): void;
  close(): void;
}

/** The loaded model. An ort.InferenceSession satisfies this interface. */
export interface SileroWorkerRunner {
  run(feeds: {
    readonly input: ort.Tensor;
    readonly state: ort.Tensor;
    readonly sr: ort.Tensor;
  }): Promise<Record<string, ort.Tensor | undefined>>;
  release?(): Promise<void>;
}

/** The state of one session in the worker: the model state and the last 64 samples of its input. */
interface SessionState {
  state: ort.Tensor;
  context: Float32Array;
}

function startState(): SessionState {
  return {
    state: new ort.Tensor("float32", new Float32Array(STATE_SIZE), [2, 1, 128]),
    context: new Float32Array(CONTEXT_SAMPLES),
  };
}

function loadOnnxModel(modelPath: string): Promise<SileroWorkerRunner> {
  return ort.InferenceSession.create(modelPath, {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });
}

/**
 * Loads the model, then does the requests of the port one at a time, in the sequence of their arrival.
 * It posts { type: "ready" } after the load. If the load fails, it rejects and posts nothing.
 */
export async function startSileroWorker(
  port: SileroWorkerPort,
  data: SileroWorkerData,
  loadModel: (modelPath: string) => Promise<SileroWorkerRunner> = loadOnnxModel,
): Promise<void> {
  const runner = await loadModel(data.modelPath);
  const sr = new ort.Tensor("int64", BigInt64Array.from([BigInt(SAMPLE_RATE)]), []);
  const sessions = new Map<number, SessionState>();
  let queue: Promise<void> = Promise.resolve();
  let stopping = false;

  const infer = async (requestId: number, sessionId: number, window: Float32Array): Promise<void> => {
    let session = sessions.get(sessionId);
    if (session === undefined) {
      session = startState();
      sessions.set(sessionId, session);
    }
    const input = new Float32Array(CONTEXT_SAMPLES + WINDOW_SAMPLES);
    input.set(session.context, 0);
    input.set(window, CONTEXT_SAMPLES);

    let results: Record<string, ort.Tensor | undefined>;
    try {
      results = await runner.run({
        input: new ort.Tensor("float32", input, [1, CONTEXT_SAMPLES + WINDOW_SAMPLES]),
        state: session.state,
        sr,
      });
    } catch (err) {
      port.postMessage({
        type: "error",
        requestId,
        code: "vad_inference_error",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const output = results.output;
    const stateN = results.stateN;
    if (!output || !stateN) {
      port.postMessage({
        type: "error",
        requestId,
        code: "vad_unexpected_output",
        message: `Unexpected Silero outputs: [${Object.keys(results).join(", ")}]`,
      });
      return;
    }

    session.state = stateN;
    session.context = input.slice(WINDOW_SAMPLES);
    const probability = (output.data as Float32Array)[0] ?? 0;
    port.postMessage({ type: "result", requestId, probability });
  };

  const taskFor = (message: SileroWorkerRequest): (() => Promise<void> | void) => {
    switch (message.type) {
      case "infer":
        return () => infer(message.requestId, message.sessionId, message.window);
      case "reset":
        return () => {
          if (sessions.has(message.sessionId)) {
            sessions.set(message.sessionId, startState());
          }
        };
      case "close":
        return () => {
          sessions.delete(message.sessionId);
        };
      case "stats":
        return () => {
          port.postMessage({ type: "stats", requestId: message.requestId, sessions: sessions.size });
        };
      case "shutdown":
        return async () => {
          try {
            await runner.release?.();
          } finally {
            port.close();
          }
        };
      default:
        // In a worker thread, this error stops the thread, and the pool rejects the open requests.
        throw new Error(`Unknown Silero worker message type: ${String((message as { type?: unknown }).type)}`);
    }
  };

  port.on("message", (message) => {
    if (stopping) {
      return;
    }
    const task = taskFor(message);
    if (message.type === "shutdown") {
      stopping = true;
    }
    queue = queue.then(task);
  });
  port.postMessage({ type: "ready" });
}

if (
  !isMainThread &&
  parentPort !== null &&
  (workerData as { readonly kind?: unknown } | null | undefined)?.kind === "silero-vad-worker"
) {
  void startSileroWorker(parentPort, workerData as SileroWorkerData);
}
