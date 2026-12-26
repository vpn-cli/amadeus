// Locked test of subtask S2 (run 20261226-1457-embsrv). The verifier wrote it before the code.
// The pinned facts of the MiniLM model files. No model file, no network.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EMBEDDINGS_MODEL_DIR,
  EMBEDDINGS_DOWNLOAD_COMMAND,
  MINILM_DIMENSION,
  MINILM_FILES,
  MINILM_LICENCE,
  MINILM_MAX_TOKENS,
  MINILM_MODEL_ID,
  MINILM_ONNX_FILE,
  MINILM_REPO,
  MINILM_REVISION,
  MINILM_TOKENIZER_FILE,
  minilmFileUrl,
} from "./minilm-files.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));

describe("minilm-files", () => {
  it("has the pinned model, repo, commit and licence", () => {
    expect(MINILM_MODEL_ID).toBe("minilm-l6-v2-int8");
    expect(MINILM_REPO).toBe("sentence-transformers/all-MiniLM-L6-v2");
    expect(MINILM_REVISION).toBe("1110a243fdf4706b3f48f1d95db1a4f5529b4d41");
    expect(MINILM_LICENCE).toBe("Apache-2.0");
    expect(MINILM_DIMENSION).toBe(384);
    expect(MINILM_MAX_TOKENS).toBe(256);
  });

  it("has the pinned ONNX file", () => {
    expect(MINILM_ONNX_FILE).toEqual({
      repoPath: "onnx/model_quint8_avx2.onnx",
      fileName: "model_quint8_avx2.onnx",
      bytes: 23046789,
      sha256: "b941bf19f1f1283680f449fa6a7336bb5600bdcd5f84d10ddc5cd72218a0fd21",
    });
  });

  it("has the pinned tokenizer.json", () => {
    expect(MINILM_TOKENIZER_FILE).toEqual({
      repoPath: "tokenizer.json",
      fileName: "tokenizer.json",
      bytes: 466247,
      sha256: "be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037",
    });
  });

  it("lists the ONNX file first, then tokenizer.json", () => {
    expect(MINILM_FILES).toEqual([MINILM_ONNX_FILE, MINILM_TOKENIZER_FILE]);
  });

  it("gives the download URLs of the pinned commit", () => {
    expect(minilmFileUrl(MINILM_ONNX_FILE)).toBe(
      "https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/1110a243fdf4706b3f48f1d95db1a4f5529b4d41/onnx/model_quint8_avx2.onnx",
    );
    expect(minilmFileUrl(MINILM_TOKENIZER_FILE)).toBe(
      "https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/1110a243fdf4706b3f48f1d95db1a4f5529b4d41/tokenizer.json",
    );
  });

  it("gives the default model folder apps/server/models/minilm-l6-v2-int8, resolved from the source folder", () => {
    expect(path.isAbsolute(DEFAULT_EMBEDDINGS_MODEL_DIR)).toBe(true);
    expect(DEFAULT_EMBEDDINGS_MODEL_DIR.split(path.sep).join("/").endsWith("apps/server/models/minilm-l6-v2-int8")).toBe(true);
    expect(DEFAULT_EMBEDDINGS_MODEL_DIR).toBe(path.resolve(testDir, "..", "..", "..", "models", "minilm-l6-v2-int8"));
  });

  it("names the download command", () => {
    expect(EMBEDDINGS_DOWNLOAD_COMMAND).toBe("pnpm -C apps/server model:embeddings");
  });
});
