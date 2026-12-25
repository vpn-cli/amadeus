// Pinned facts of the candidate embeddings models. This module has no I/O.
// Sources (read on 2026-12-25): spikes/help-embeddings/README.md, section "Model facts".
import { resolve } from "node:path";

/** One file of a model repo on the Hugging Face host, pinned to a commit. */
export interface PinnedFile {
  /** The path of the file in the model repo. */
  readonly repoPath: string;
  /** The size in bytes, from the field `size` of the file list of the host. */
  readonly bytes: number;
  readonly sha256: string;
}

export type Pooling = "mean" | "cls";

export interface EmbeddingModel {
  /** The id of the model in this spike. It is also the name of its folder below out/. */
  readonly id: string;
  readonly name: string;
  /** The model repo on Hugging Face. */
  readonly repo: string;
  /** The commit of the model repo. */
  readonly revision: string;
  readonly licence: string;
  readonly onnx: PinnedFile;
  readonly tokenizer: PinnedFile;
  /** The pooling of the token vectors (file 1_Pooling/config.json of the model repo). */
  readonly pooling: Pooling;
  /** The length of the output vector. */
  readonly dimension: number;
  /** The maximum number of tokens, with [CLS] and [SEP] (file sentence_bert_config.json). */
  readonly maxTokens: number;
}

/** One measured setting: a model and the text that goes before each query. */
export interface EmbeddingVariant {
  readonly id: string;
  readonly model: EmbeddingModel;
  /** The text before each query. "" for no text. Passages never get a prefix. */
  readonly queryPrefix: string;
}

const MINILM_REPO = "sentence-transformers/all-MiniLM-L6-v2";
const MINILM_REVISION = "1110a243fdf4706b3f48f1d95db1a4f5529b4d41";
const MINILM_TOKENIZER: PinnedFile = {
  repoPath: "tokenizer.json",
  bytes: 466247,
  sha256: "be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037",
};

export const MINILM_FP32: EmbeddingModel = {
  id: "minilm-l6-v2",
  name: "all-MiniLM-L6-v2, file onnx/model.onnx",
  repo: MINILM_REPO,
  revision: MINILM_REVISION,
  licence: "Apache-2.0",
  onnx: {
    repoPath: "onnx/model.onnx",
    bytes: 90405214,
    sha256: "6fd5d72fe4589f189f8ebc006442dbb529bb7ce38f8082112682524616046452",
  },
  tokenizer: MINILM_TOKENIZER,
  pooling: "mean",
  dimension: 384,
  maxTokens: 256,
};

export const MINILM_INT8: EmbeddingModel = {
  id: "minilm-l6-v2-int8",
  name: "all-MiniLM-L6-v2, file onnx/model_quint8_avx2.onnx",
  repo: MINILM_REPO,
  revision: MINILM_REVISION,
  licence: "Apache-2.0",
  onnx: {
    repoPath: "onnx/model_quint8_avx2.onnx",
    bytes: 23046789,
    sha256: "b941bf19f1f1283680f449fa6a7336bb5600bdcd5f84d10ddc5cd72218a0fd21",
  },
  tokenizer: MINILM_TOKENIZER,
  pooling: "mean",
  dimension: 384,
  maxTokens: 256,
};

export const BGE_SMALL: EmbeddingModel = {
  id: "bge-small-en-v1.5",
  name: "bge-small-en-v1.5, file onnx/model.onnx",
  repo: "BAAI/bge-small-en-v1.5",
  revision: "5c38ec7c405ec4b44b94cc5a9bb96e735b38267a",
  licence: "MIT",
  onnx: {
    repoPath: "onnx/model.onnx",
    bytes: 133093490,
    sha256: "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35",
  },
  tokenizer: {
    repoPath: "tokenizer.json",
    bytes: 711396,
    sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
  },
  pooling: "cls",
  dimension: 384,
  maxTokens: 512,
};

export const MODELS: readonly EmbeddingModel[] = [MINILM_FP32, MINILM_INT8, BGE_SMALL];

/** The query instruction of the bge v1.5 model card, for a short query and a long passage. */
export const BGE_QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: ";

export const VARIANTS: readonly EmbeddingVariant[] = [
  { id: "minilm-l6-v2", model: MINILM_FP32, queryPrefix: "" },
  { id: "minilm-l6-v2-int8", model: MINILM_INT8, queryPrefix: "" },
  { id: "bge-small-en-v1.5", model: BGE_SMALL, queryPrefix: "" },
  { id: "bge-small-en-v1.5-instruction", model: BGE_SMALL, queryPrefix: BGE_QUERY_INSTRUCTION },
];

/** The download URL of a pinned file: the public host, the pinned commit, no API key. */
export function fileUrl(model: EmbeddingModel, file: PinnedFile): string {
  return `https://huggingface.co/${model.repo}/resolve/${model.revision}/${file.repoPath}`;
}

/** The folder of all downloads. It is in .gitignore. */
export const OUT_DIR: string = resolve(import.meta.dirname, "out");

/** The folder of one model below out/. Each model has its own folder. */
export function modelDir(model: EmbeddingModel, outDir: string = OUT_DIR): string {
  return resolve(outDir, model.id);
}

/** The local path of a pinned file: its base name in the folder of the model. */
export function localPath(model: EmbeddingModel, file: PinnedFile, outDir: string = OUT_DIR): string {
  const base = file.repoPath.split("/").pop() ?? file.repoPath;
  return resolve(modelDir(model, outDir), base);
}

export function variantById(id: string): EmbeddingVariant | undefined {
  return VARIANTS.find((v) => v.id === id);
}

export function modelById(id: string): EmbeddingModel | undefined {
  return MODELS.find((m) => m.id === id);
}

/**
 * The passage text of one help article: the title, a full stop, a space and the body.
 * The titles of the corpus have no full stop at the end.
 */
export function passageText(article: { readonly title: string; readonly body: string }): string {
  return `${article.title}. ${article.body}`;
}

/** The query text of a variant: the prefix and the query. */
export function queryText(variant: EmbeddingVariant, query: string): string {
  return `${variant.queryPrefix}${query}`;
}

/**
 * Each text that a variant encodes, by key: passage:<article id> for each article, and
 * query:<query id> (no prefix) or instruction:<query id> (with the prefix) for each query.
 * The keys are the keys of reference/tokens-reference.json.
 */
export function variantTexts(
  variant: EmbeddingVariant,
  articles: readonly { readonly id: string; readonly title: string; readonly body: string }[],
  queries: readonly { readonly id: string; readonly query: string }[],
): Map<string, string> {
  const texts = new Map<string, string>();
  for (const a of articles) texts.set(`passage:${a.id}`, passageText(a));
  const kind = variant.queryPrefix === "" ? "query" : "instruction";
  for (const q of queries) texts.set(`${kind}:${q.id}`, queryText(variant, q.query));
  return texts;
}
