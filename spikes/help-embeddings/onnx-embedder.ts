// The embeddings model session on onnxruntime-node. Only this file and download-model.ts import the runtime.
// The session options are the options of spikes/silero-vad and apps/server: CPU, 1 intra-op and 1 inter-op thread.
import * as ort from "onnxruntime-node";
import type { EmbeddingModel } from "./models.js";
import { l2Normalize, poolTokens } from "./pooling.js";
import type { BertTokenizer } from "./tokenizer.js";

export const INPUT_NAMES = ["input_ids", "attention_mask", "token_type_ids"] as const;
export const OUTPUT_NAME = "last_hidden_state";

export interface OnnxEmbedder {
  /** The vector of length 1 of one text. It rejects when the signal is aborted. */
  embed(text: string, signal: AbortSignal): Promise<Float32Array>;
  /** The time of the last session.run call, in ms. */
  readonly lastInferenceMs: number;
  close(): Promise<void>;
}

function int64Tensor(values: readonly number[]): ort.Tensor {
  return new ort.Tensor("int64", BigInt64Array.from(values, (v) => BigInt(v)), [1, values.length]);
}

export async function createOnnxEmbedder(
  model: EmbeddingModel,
  onnxPath: string,
  tokenizer: BertTokenizer,
  now: () => number,
): Promise<OnnxEmbedder> {
  const session = await ort.InferenceSession.create(onnxPath, {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });
  const inputs = [...session.inputNames];
  const outputs = [...session.outputNames];
  if (JSON.stringify(inputs) !== JSON.stringify(INPUT_NAMES) || !outputs.includes(OUTPUT_NAME)) {
    await session.release();
    throw new Error(`The model has the inputs ${JSON.stringify(inputs)} and the outputs ${JSON.stringify(outputs)}.`);
  }

  let lastInferenceMs = 0;
  return {
    get lastInferenceMs(): number {
      return lastInferenceMs;
    },
    async embed(text: string, signal: AbortSignal): Promise<Float32Array> {
      if (signal.aborted) throw new Error("embed aborted", { cause: signal.reason });
      const { ids } = tokenizer.encode(text, model.maxTokens);
      const feeds = {
        input_ids: int64Tensor(ids),
        attention_mask: int64Tensor(ids.map(() => 1)),
        token_type_ids: int64Tensor(ids.map(() => 0)),
      };
      const start = now();
      // onnxruntime-node has no cancel of a running session.run. The check after the call stops the search.
      const result = await session.run(feeds);
      lastInferenceMs = now() - start;
      if (signal.aborted) throw new Error("embed aborted", { cause: signal.reason });
      const hidden = result[OUTPUT_NAME];
      if (hidden === undefined || !(hidden.data instanceof Float32Array)) {
        throw new Error(`The output ${OUTPUT_NAME} is not a float32 tensor.`);
      }
      const dims = hidden.dims;
      if (dims.length !== 3 || dims[0] !== 1 || dims[1] !== ids.length || dims[2] !== model.dimension) {
        throw new Error(`The output ${OUTPUT_NAME} has the shape ${JSON.stringify(dims)}, not [1, ${ids.length}, ${model.dimension}].`);
      }
      return l2Normalize(poolTokens(hidden.data, ids.length, model.dimension, model.pooling));
    },
    async close(): Promise<void> {
      await session.release();
    },
  };
}
