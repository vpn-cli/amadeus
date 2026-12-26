import path from "node:path";
import { fileURLToPath } from "node:url";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import * as ort from "onnxruntime-node";
import {
  DEFAULT_SEGMENTER_CONFIG,
  VadHysteresisSegmenter,
} from "../../vad/segmenter.js";
import {
  AdapterError,
  type VadAdapter,
  type VadSegmentEvent,
  type VadSegmenter,
  type VadSegmenterAdapter,
  type VadSession,
} from "../types.js";
import { disableOrtTelemetry } from "./ort-telemetry.js";

export const SILERO_SAMPLE_RATE = 16_000;
export const SILERO_WINDOW_SAMPLES = 512;
export const SILERO_CONTEXT_SAMPLES = 64;
export const SILERO_STATE_SIZE = 2 * 1 * 128;
export const MIC_FRAME_SAMPLES = MIC_FRAME_BYTES / 2; // 320 samples (20 ms)

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SILERO_MODEL_PATH = path.resolve(
  __dirname,
  "../../assets/models/silero_vad.onnx",
);

export interface SileroInferenceRunner {
  run(feeds: {
    readonly input: ort.Tensor;
    readonly state: ort.Tensor;
    readonly sr: ort.Tensor;
  }): Promise<Record<string, ort.Tensor | undefined>>;
  release?(): Promise<void>;
}

/** Loads the Silero ONNX model from a file. */
export type SileroModelLoader = (modelPath: string) => Promise<SileroInferenceRunner>;

const loadOnnxModel: SileroModelLoader = (modelPath) => {
  // Before the first session of the process: a later value has no effect (see ort-telemetry.ts).
  disableOrtTelemetry();
  return ort.InferenceSession.create(modelPath, {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });
};

/**
 * Keeps one loaded model for each model path. All calls share it, because a
 * Silero session keeps its state in the call, not in the model.
 * A failed load is not kept, so the next call loads the model again.
 */
export class SileroModelCache {
  readonly #load: SileroModelLoader;
  readonly #runners = new Map<string, Promise<SileroInferenceRunner>>();

  constructor(load: SileroModelLoader = loadOnnxModel) {
    this.#load = load;
  }

  get(modelPath: string): Promise<SileroInferenceRunner> {
    let cached = this.#runners.get(modelPath);
    if (!cached) {
      cached = (async () => this.#load(modelPath))().catch((err: unknown) => {
        this.#runners.delete(modelPath);
        throw err;
      });
      this.#runners.set(modelPath, cached);
    }
    return cached;
  }
}

/** The cache of the process. The adapters use it when no other cache is given. */
const processModelCache = new SileroModelCache();

export interface SileroAdapterOptions {
  readonly modelPath?: string;
  /** Gives each call its own runner and skips the model cache (tests). */
  readonly createRunner?: (modelPath: string) => Promise<SileroInferenceRunner>;
  readonly modelCache?: SileroModelCache;
}

function toVadOpenError(err: unknown): AdapterError {
  if (err instanceof AdapterError) {
    return err;
  }
  return new AdapterError({
    stage: "vad",
    code: "vad_open_failed",
    message: err instanceof Error ? err.message : String(err),
    retryable: false,
    cause: err,
  });
}

/**
 * Loads the model into the cache before the first call. Without this, the
 * first call waits for the load before session_ready.
 */
export async function preloadSileroModel(
  options: Pick<SileroAdapterOptions, "modelPath" | "modelCache"> = {},
): Promise<void> {
  const cache = options.modelCache ?? processModelCache;
  try {
    await cache.get(options.modelPath ?? DEFAULT_SILERO_MODEL_PATH);
  } catch (err) {
    throw toVadOpenError(err);
  }
}

/**
 * Call-scoped Silero VAD v6.3 ONNX session computing speech probabilities
 * per 512-sample (32 ms) 16 kHz Float32 window with 64-sample rolling context.
 */
export class SileroVadSession implements VadSession {
  readonly #runner: SileroInferenceRunner;
  #state: ort.Tensor;
  readonly #context = new Float32Array(SILERO_CONTEXT_SAMPLES);
  readonly #inputBuffer = new Float32Array(
    SILERO_CONTEXT_SAMPLES + SILERO_WINDOW_SAMPLES,
  );
  readonly #srTensor: ort.Tensor;
  #opQueue: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(runner: SileroInferenceRunner) {
    this.#runner = runner;
    this.#state = new ort.Tensor(
      "float32",
      new Float32Array(SILERO_STATE_SIZE),
      [2, 1, 128],
    );
    this.#srTensor = new ort.Tensor(
      "int64",
      BigInt64Array.from([BigInt(SILERO_SAMPLE_RATE)]),
      [],
    );
  }

  reset(): void {
    this.#context.fill(0);
    this.#state = new ort.Tensor(
      "float32",
      new Float32Array(SILERO_STATE_SIZE),
      [2, 1, 128],
    );
  }

  probability(window512: Float32Array): Promise<number> {
    if (this.#closed) {
      return Promise.resolve(0);
    }
    if (window512.length !== SILERO_WINDOW_SAMPLES) {
      return Promise.reject(
        new AdapterError({
          stage: "vad",
          code: "vad_invalid_window",
          message: `Expected ${SILERO_WINDOW_SAMPLES} samples, got ${window512.length}`,
          retryable: false,
        }),
      );
    }

    const next = this.#opQueue.then(async () => {
      if (this.#closed) {
        return 0;
      }
      this.#inputBuffer.set(this.#context, 0);
      this.#inputBuffer.set(window512, SILERO_CONTEXT_SAMPLES);

      const inputTensor = new ort.Tensor("float32", this.#inputBuffer, [
        1,
        SILERO_CONTEXT_SAMPLES + SILERO_WINDOW_SAMPLES,
      ]);

      let results: Record<string, ort.Tensor | undefined>;
      try {
        results = await this.#runner.run({
          input: inputTensor,
          state: this.#state,
          sr: this.#srTensor,
        });
      } catch (err) {
        throw new AdapterError({
          stage: "vad",
          code: "vad_inference_error",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
          cause: err,
        });
      }

      const outProb = results.output;
      const outState = results.stateN;
      if (!outProb || !outState) {
        throw new AdapterError({
          stage: "vad",
          code: "vad_unexpected_output",
          message: `Unexpected Silero outputs: [${Object.keys(results).join(", ")}]`,
          retryable: false,
        });
      }

      this.#state = outState;
      this.#context.set(this.#inputBuffer.subarray(SILERO_WINDOW_SAMPLES));
      const data = outProb.data as Float32Array;
      return data[0] ?? 0;
    });

    this.#opQueue = next.catch(() => {});
    return next;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#opQueue;
  }
}

/**
 * Silero VadAdapter creating per-call VadSession instances.
 */
export class SileroVadAdapter implements VadAdapter {
  readonly name = "silero-vad";
  readonly #modelPath: string;
  readonly #createRunner:
    | ((modelPath: string) => Promise<SileroInferenceRunner>)
    | undefined;
  readonly #modelCache: SileroModelCache;

  constructor(options: SileroAdapterOptions = {}) {
    this.#modelPath = options.modelPath ?? DEFAULT_SILERO_MODEL_PATH;
    this.#createRunner = options.createRunner;
    this.#modelCache = options.modelCache ?? processModelCache;
  }

  async open(): Promise<VadSession> {
    try {
      const runner = this.#createRunner
        ? await this.#createRunner(this.#modelPath)
        : await this.#modelCache.get(this.#modelPath);
      return new SileroVadSession(runner);
    } catch (err) {
      throw toVadOpenError(err);
    }
  }
}

/**
 * Re-chunks 20 ms (320-sample / 640 B) PCM16LE frames into 32 ms (512-sample)
 * Silero windows and drives the pure VadHysteresisSegmenter.
 */
export class SileroVadSegmenter implements VadSegmenter {
  readonly #vadSession: VadSession;
  readonly #segmenter = new VadHysteresisSegmenter(DEFAULT_SEGMENTER_CONFIG);
  readonly #windowBuf = new Float32Array(SILERO_WINDOW_SAMPLES);
  #bufferedSamples = 0;
  #opQueue: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(vadSession: VadSession) {
    this.#vadSession = vadSession;
  }

  feedFrame(
    pcm16Frame640B: Uint8Array,
    seq: number,
  ): Promise<readonly VadSegmentEvent[]> {
    if (this.#closed) {
      return Promise.resolve([]);
    }
    if (pcm16Frame640B.byteLength !== MIC_FRAME_BYTES) {
      return Promise.reject(
        new AdapterError({
          stage: "vad",
          code: "bad_frame_size",
          message: `Expected ${MIC_FRAME_BYTES}-byte frame, got ${pcm16Frame640B.byteLength}`,
          retryable: false,
        }),
      );
    }

    const frameCopy = pcm16Frame640B.slice();
    const runTask = this.#opQueue.then(async (): Promise<readonly VadSegmentEvent[]> => {
      if (this.#closed) {
        return [];
      }
      const view = new DataView(
        frameCopy.buffer,
        frameCopy.byteOffset,
        frameCopy.byteLength,
      );
      const emitted: VadSegmentEvent[] = [];

      for (let i = 0; i < MIC_FRAME_SAMPLES; i += 1) {
        this.#windowBuf[this.#bufferedSamples] = view.getInt16(i * 2, true) / 32768;
        this.#bufferedSamples += 1;

        if (this.#bufferedSamples === SILERO_WINDOW_SAMPLES) {
          this.#bufferedSamples = 0;
          const prob = await this.#vadSession.probability(this.#windowBuf);
          const segEvents = this.#segmenter.push(prob);
          for (const ev of segEvents) {
            if (ev.type === "speech_start") {
              emitted.push({
                type: "speech_confirm",
                seq,
                startSeq: Math.floor(ev.startMs / 20),
              });
            } else {
              const endSample = Math.max(
                1,
                Math.round((ev.endMs * SILERO_SAMPLE_RATE) / 1000),
              );
              emitted.push({
                type: "speech_end",
                seq,
                t0Seq: Math.floor((endSample - 1) / MIC_FRAME_SAMPLES),
                vadEndMs: ev.vadEndMs,
              });
            }
          }
        }
      }

      return emitted;
    });

    this.#opQueue = runTask.catch(() => {});
    return runTask;
  }

  reset(): void {
    this.#bufferedSamples = 0;
    this.#windowBuf.fill(0);
    this.#segmenter.reset();
    this.#vadSession.reset();
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#opQueue;
    await this.#vadSession.close();
  }
}

/**
 * VadSegmenterAdapter backed by Silero VAD v6.3 ONNX + pure VadHysteresisSegmenter.
 */
export class SileroVadSegmenterAdapter implements VadSegmenterAdapter {
  readonly name = "silero-vad";
  readonly #vadAdapter: SileroVadAdapter;

  constructor(options: SileroAdapterOptions = {}) {
    this.#vadAdapter = new SileroVadAdapter(options);
  }

  async open(): Promise<VadSegmenter> {
    const session = await this.#vadAdapter.open();
    return new SileroVadSegmenter(session);
  }
}
