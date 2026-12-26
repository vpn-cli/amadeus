// Pinned facts of the MiniLM embeddings model files. This module has no I/O and does not load the runtime.
// Source: spikes/help-embeddings/README.md (PR #63), section "Model facts". Licence of the model: Apache-2.0.
import path from "node:path";
import { fileURLToPath } from "node:url";

/** One file of the model repo on the Hugging Face host, pinned to a commit. */
export interface PinnedModelFile {
  /** The path of the file in the model repo. */
  readonly repoPath: string;
  /** The name of the file in the local model folder. */
  readonly fileName: string;
  /** The size in bytes. */
  readonly bytes: number;
  readonly sha256: string;
}

export const MINILM_MODEL_ID = "minilm-l6-v2-int8";
export const MINILM_REPO = "sentence-transformers/all-MiniLM-L6-v2";
export const MINILM_REVISION = "1110a243fdf4706b3f48f1d95db1a4f5529b4d41";
export const MINILM_LICENCE = "Apache-2.0";

export const MINILM_ONNX_FILE: PinnedModelFile = Object.freeze({
  repoPath: "onnx/model_quint8_avx2.onnx",
  fileName: "model_quint8_avx2.onnx",
  bytes: 23046789,
  sha256: "b941bf19f1f1283680f449fa6a7336bb5600bdcd5f84d10ddc5cd72218a0fd21",
});

export const MINILM_TOKENIZER_FILE: PinnedModelFile = Object.freeze({
  repoPath: "tokenizer.json",
  fileName: "tokenizer.json",
  bytes: 466247,
  sha256: "be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037",
});

/** The files of the model: the ONNX file first, then tokenizer.json. */
export const MINILM_FILES: readonly PinnedModelFile[] = Object.freeze([MINILM_ONNX_FILE, MINILM_TOKENIZER_FILE]);

/** The number of values in each vector. */
export const MINILM_DIMENSION = 384;
/** The maximum number of tokens of one text, with [CLS] and [SEP]. */
export const MINILM_MAX_TOKENS = 256;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
/** apps/server/models/minilm-l6-v2-int8. The model files stay out of git. */
export const DEFAULT_EMBEDDINGS_MODEL_DIR = path.resolve(moduleDir, "..", "..", "..", "models", MINILM_MODEL_ID);

/** The command that downloads the model files. Run it from the repo root. */
export const EMBEDDINGS_DOWNLOAD_COMMAND = "pnpm -C apps/server model:embeddings";

/** The download URL of one file at the pinned commit. */
export function minilmFileUrl(file: PinnedModelFile): string {
  return `https://huggingface.co/${MINILM_REPO}/resolve/${MINILM_REVISION}/${file.repoPath}`;
}
