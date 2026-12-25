// Tests of the pinned model facts and the text rules. No model file and no network.
// The corpus, the query set and reference/tokens-reference.json are files of the repo.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadHelpCorpus } from "../../apps/server/src/tools/help/corpus.js";
import { loadHelpQuerySet } from "../../apps/server/src/tools/help/query-set.js";
import {
  BGE_QUERY_INSTRUCTION,
  BGE_SMALL,
  fileUrl,
  localPath,
  MINILM_FP32,
  MINILM_INT8,
  MODELS,
  OUT_DIR,
  passageText,
  queryText,
  VARIANTS,
  variantById,
  variantTexts,
} from "./models.js";
import type { TokenReference } from "./parity.js";

const SPIKE_DIR = path.dirname(fileURLToPath(import.meta.url));

describe("pinned model facts", () => {
  it("has the pinned files of each model", () => {
    expect(MINILM_FP32.repo).toBe("sentence-transformers/all-MiniLM-L6-v2");
    expect(MINILM_FP32.revision).toBe("1110a243fdf4706b3f48f1d95db1a4f5529b4d41");
    expect(MINILM_FP32.onnx).toEqual({
      repoPath: "onnx/model.onnx",
      bytes: 90405214,
      sha256: "6fd5d72fe4589f189f8ebc006442dbb529bb7ce38f8082112682524616046452",
    });
    expect(MINILM_INT8.onnx).toEqual({
      repoPath: "onnx/model_quint8_avx2.onnx",
      bytes: 23046789,
      sha256: "b941bf19f1f1283680f449fa6a7336bb5600bdcd5f84d10ddc5cd72218a0fd21",
    });
    expect(MINILM_INT8.tokenizer).toEqual(MINILM_FP32.tokenizer);
    expect(MINILM_FP32.tokenizer.sha256).toBe("be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037");
    expect(BGE_SMALL.repo).toBe("BAAI/bge-small-en-v1.5");
    expect(BGE_SMALL.revision).toBe("5c38ec7c405ec4b44b94cc5a9bb96e735b38267a");
    expect(BGE_SMALL.onnx).toEqual({
      repoPath: "onnx/model.onnx",
      bytes: 133093490,
      sha256: "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35",
    });
    expect(BGE_SMALL.tokenizer.sha256).toBe("d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66");
    expect(MODELS.map((m) => [m.licence, m.pooling, m.dimension, m.maxTokens])).toEqual([
      ["Apache-2.0", "mean", 384, 256],
      ["Apache-2.0", "mean", 384, 256],
      ["MIT", "cls", 384, 512],
    ]);
  });

  it("keeps each ONNX file below 150 MB", () => {
    for (const m of MODELS) expect(m.onnx.bytes).toBeLessThan(150_000_000);
  });

  it("downloads from the pinned commit of the public host", () => {
    expect(fileUrl(BGE_SMALL, BGE_SMALL.onnx)).toBe(
      "https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/5c38ec7c405ec4b44b94cc5a9bb96e735b38267a/onnx/model.onnx",
    );
    expect(fileUrl(MINILM_INT8, MINILM_INT8.onnx)).toBe(
      "https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/1110a243fdf4706b3f48f1d95db1a4f5529b4d41/onnx/model_quint8_avx2.onnx",
    );
  });

  it("puts each model in its own folder below out/", () => {
    expect(path.resolve(OUT_DIR)).toBe(path.resolve(SPIKE_DIR, "out"));
    expect(path.resolve(localPath(MINILM_INT8, MINILM_INT8.onnx))).toBe(path.resolve(SPIKE_DIR, "out", "minilm-l6-v2-int8", "model_quint8_avx2.onnx"));
    expect(new Set(MODELS.map((m) => m.id)).size).toBe(MODELS.length);
  });
});

describe("text rules", () => {
  it("makes the passage text and the query text", () => {
    expect(passageText({ title: "Cancel an order", body: "You can cancel." })).toBe("Cancel an order. You can cancel.");
    const instruction = variantById("bge-small-en-v1.5-instruction");
    expect(instruction?.queryPrefix).toBe(BGE_QUERY_INSTRUCTION);
    expect(BGE_QUERY_INSTRUCTION).toBe("Represent this sentence for searching relevant passages: ");
    if (instruction === undefined) throw new Error("no variant");
    expect(queryText(instruction, "where is my parcel")).toBe("Represent this sentence for searching relevant passages: where is my parcel");
    expect(VARIANTS.filter((v) => v.queryPrefix !== "").map((v) => v.id)).toEqual(["bge-small-en-v1.5-instruction"]);
  });

  it("has reference ids for each text of each variant", () => {
    const corpus = loadHelpCorpus();
    const queries = loadHelpQuerySet(corpus).queries;
    const reference = JSON.parse(readFileSync(path.join(SPIKE_DIR, "reference", "tokens-reference.json"), "utf8")) as TokenReference;
    expect(reference.tokenizers).toBe("1.0.1");
    for (const variant of VARIANTS) {
      const entry = reference.models.find((m) => m.tokenizerSha256 === variant.model.tokenizer.sha256);
      expect(entry, variant.id).toBeDefined();
      const keys = [...variantTexts(variant, corpus.articles, queries).keys()];
      expect(keys).toHaveLength(corpus.articles.length + queries.length);
      for (const key of keys) expect(entry?.ids[key], `${variant.id} ${key}`).toBeDefined();
    }
  });
});
