// The MiniLM embeddings adapter (sentence-transformers/all-MiniLM-L6-v2, quantized int8 ONNX file).
// This is the only server file that loads the embeddings model with onnxruntime-node.
// The session options are the options of the Silero VAD adapter: CPU, 1 intra-op and 1 inter-op thread.
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as ort from "onnxruntime-node";
import type { EmbeddingsAdapter } from "../types.js";
import { disableOrtTelemetry } from "../vad/ort-telemetry.js";
import {
  DEFAULT_EMBEDDINGS_MODEL_DIR,
  EMBEDDINGS_DOWNLOAD_COMMAND,
  MINILM_DIMENSION,
  MINILM_MAX_TOKENS,
  MINILM_ONNX_FILE,
  MINILM_TOKENIZER_FILE,
} from "./minilm-files.js";
import { l2Normalize, poolTokens } from "./pooling.js";
import { parseBertTokenizer, type BertTokenizer } from "./tokenizer.js";

export const MINILM_ADAPTER_NAME = "minilm-l6-v2-int8";
export const MINILM_INPUT_NAMES = ["input_ids", "attention_mask", "token_type_ids"] as const;
export const MINILM_OUTPUT_NAME = "last_hidden_state";

/** The all-MiniLM-L6-v2 model card gives no prefix for a query or a passage. */
export const MINILM_PREFIXES: Readonly<{ query: string; passage: string }> = Object.freeze({ query: "", passage: "" });

/** The part of an inference session that the adapter uses. Tests give a fake runner. */
export interface MiniLmInferenceRunner {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, ort.Tensor>): Promise<Record<string, ort.Tensor | undefined>>;
  release(): Promise<void>;
}

export interface MiniLmOnnxOptions {
  /** The folder of model_quint8_avx2.onnx and tokenizer.json. Default: DEFAULT_EMBEDDINGS_MODEL_DIR. */
  readonly modelDir?: string;
  /** Makes the inference runner for the ONNX file. Default: an onnxruntime-node session on the CPU. */
  readonly createRunner?: (onnxPath: string) => Promise<MiniLmInferenceRunner>;
  /** The text that the adapter adds before a query or a passage. Default: MINILM_PREFIXES. */
  readonly prefixes?: Readonly<{ query: string; passage: string }>;
}

/** The error when 1 or 2 model files are absent. The message names the download command. */
export class MissingEmbeddingsModelError extends Error {
  readonly missing: readonly string[];

  constructor(missing: readonly string[]) {
    super(
      `The embeddings model files are absent: ${missing.join(", ")}. ` +
        `Download them with "${EMBEDDINGS_DOWNLOAD_COMMAND}" from the repo root.`,
    );
    this.name = "MissingEmbeddingsModelError";
    this.missing = Object.freeze([...missing]);
  }
}

function isFile(filePath: string): boolean {
  return statSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
}

/** The paths of the 2 model files. Throws MissingEmbeddingsModelError if 1 or 2 files are absent. */
export function minilmModelPaths(modelDir?: string): { readonly onnxPath: string; readonly tokenizerPath: string } {
  const dir = modelDir ?? DEFAULT_EMBEDDINGS_MODEL_DIR;
  const onnxPath = path.join(dir, MINILM_ONNX_FILE.fileName);
  const tokenizerPath = path.join(dir, MINILM_TOKENIZER_FILE.fileName);
  const missing = [onnxPath, tokenizerPath].filter((filePath) => !isFile(filePath));
  if (missing.length > 0) throw new MissingEmbeddingsModelError(missing);
  return { onnxPath, tokenizerPath };
}

const createOnnxRunner = async (onnxPath: string): Promise<MiniLmInferenceRunner> => {
  // Before the first session of the process: a later value has no effect (see ../vad/ort-telemetry.ts).
  disableOrtTelemetry();
  return ort.InferenceSession.create(onnxPath, {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });
};

function sameNames(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((name, i) => name === expected[i]);
}

/** Loads the tokenizer and the ONNX file, and checks the input and output names of the model. */
export async function loadMiniLmOnnxEmbeddingsAdapter(options: MiniLmOnnxOptions = {}): Promise<MiniLmOnnxEmbeddingsAdapter> {
  const { onnxPath, tokenizerPath } = minilmModelPaths(options.modelDir);
  const tokenizer = parseBertTokenizer(JSON.parse(await readFile(tokenizerPath, "utf8")));
  const runner = await (options.createRunner ?? createOnnxRunner)(onnxPath);
  if (!sameNames(runner.inputNames, MINILM_INPUT_NAMES) || !runner.outputNames.includes(MINILM_OUTPUT_NAME)) {
    await runner.release();
    throw new Error(
      `The embeddings model has the inputs ${JSON.stringify(runner.inputNames)} and the outputs ` +
        `${JSON.stringify(runner.outputNames)}, not the inputs ${JSON.stringify(MINILM_INPUT_NAMES)} and the output ${MINILM_OUTPUT_NAME}.`,
    );
  }
  const prefixes = Object.freeze({ ...(options.prefixes ?? MINILM_PREFIXES) });
  return new MiniLmOnnxEmbeddingsAdapter(tokenizer, runner, prefixes);
}

function abortedError(signal: AbortSignal): Error {
  return new Error("Embeddings embed aborted", { cause: signal.reason });
}

function int64Tensor(values: readonly number[], fill?: number): ort.Tensor {
  const data = BigInt64Array.from(values, (v) => BigInt(fill ?? v));
  return new ort.Tensor("int64", data, [1, values.length]);
}

export class MiniLmOnnxEmbeddingsAdapter implements EmbeddingsAdapter {
  readonly name = MINILM_ADAPTER_NAME;
  readonly dimension = MINILM_DIMENSION;
  readonly #tokenizer: BertTokenizer;
  readonly #runner: MiniLmInferenceRunner;
  readonly #prefixes: Readonly<{ query: string; passage: string }>;

  constructor(tokenizer: BertTokenizer, runner: MiniLmInferenceRunner, prefixes: Readonly<{ query: string; passage: string }>) {
    this.#tokenizer = tokenizer;
    this.#runner = runner;
    this.#prefixes = prefixes;
  }

  async embed(text: string, kind: "query" | "passage", signal: AbortSignal): Promise<Float32Array> {
    if (signal.aborted) throw abortedError(signal);
    const { ids } = this.#tokenizer.encode(this.#prefixes[kind] + text, MINILM_MAX_TOKENS);
    const feeds: Record<string, ort.Tensor> = {
      input_ids: int64Tensor(ids),
      attention_mask: int64Tensor(ids, 1),
      token_type_ids: int64Tensor(ids, 0),
    };
    const result = await this.#run(feeds, signal);
    const hidden = result[MINILM_OUTPUT_NAME];
    if (hidden === undefined || hidden.type !== "float32" || !(hidden.data instanceof Float32Array)) {
      throw new Error(`The output ${MINILM_OUTPUT_NAME} of the embeddings model is not a float32 tensor.`);
    }
    const dims = hidden.dims;
    if (dims.length !== 3 || dims[0] !== 1 || dims[1] !== ids.length || dims[2] !== MINILM_DIMENSION) {
      throw new Error(
        `The output ${MINILM_OUTPUT_NAME} has the shape ${JSON.stringify(dims)}, not [1, ${ids.length}, ${MINILM_DIMENSION}].`,
      );
    }
    return l2Normalize(poolTokens(hidden.data, ids.length, MINILM_DIMENSION, "mean"));
  }

  /** Releases the inference session. */
  async close(): Promise<void> {
    await this.#runner.release();
  }

  /**
   * Runs the model. onnxruntime-node cannot stop a started run, so an abort rejects at once
   * and the late result is dropped.
   */
  #run(feeds: Record<string, ort.Tensor>, signal: AbortSignal): Promise<Record<string, ort.Tensor | undefined>> {
    const running = this.#runner.run(feeds);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        reject(abortedError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      running.then(
        (result) => {
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }
}
