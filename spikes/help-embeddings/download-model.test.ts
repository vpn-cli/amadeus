// Tests of the download with a fake fetch function and a temp folder: no server, no network, no model file.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureFile, ensureModelFiles, ModelDownloadError, modelsOfArgs, sha256Hex } from "./download-model.js";
import { fileUrl, MINILM_INT8, MODELS, type EmbeddingModel } from "./models.js";

const BODY = new TextEncoder().encode("fake model bytes for the test");
const BODY_SHA256 = createHash("sha256").update(BODY).digest("hex");
const EXPECTED = { sha256: BODY_SHA256, bytes: BODY.byteLength };
const URL_A = "https://huggingface.co/x/y/resolve/0123/model.onnx";
const quiet = (): void => {};

interface FetchCall {
  readonly url: string;
  readonly headers: readonly string[];
  readonly redirect: string | undefined;
}

/** A fake fetch function. It records each call and gives the response of `answer`. */
function fakeFetch(answer: (url: string) => Response): { readonly fetch: typeof globalThis.fetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const names = [...new Headers(init?.headers)].map(([name]) => name.toLowerCase());
    calls.push({ url, headers: names.sort(), redirect: init?.redirect });
    return answer(url);
  };
  return { fetch, calls };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("The promise did not reject.");
}

describe("ensureFile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-help-embeddings-download-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the file when the size and the SHA-256 are correct, and replaces a wrong file", async () => {
    const filePath = path.join(dir, "new-folder", "model.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    expect(await ensureFile(filePath, URL_A, EXPECTED, { fetch: fake.fetch, log: quiet })).toBe(filePath);
    expect(fake.calls).toHaveLength(1);
    expect(new Uint8Array(await readFile(filePath))).toEqual(BODY);

    const stalePath = path.join(dir, "stale.onnx");
    await writeFile(stalePath, "old bytes");
    const again = fakeFetch(() => new Response(BODY, { status: 200 }));
    await ensureFile(stalePath, URL_A, EXPECTED, { fetch: again.fetch, log: quiet });
    expect(again.calls).toHaveLength(1);
    expect(new Uint8Array(await readFile(stalePath))).toEqual(BODY);
  });

  it("does not call fetch when the file has the expected SHA-256", async () => {
    const filePath = path.join(dir, "model.onnx");
    await writeFile(filePath, BODY);
    const fake = fakeFetch(() => {
      throw new Error("fetch must not be called");
    });
    expect(await ensureFile(filePath, URL_A, EXPECTED, { fetch: fake.fetch, log: quiet })).toBe(filePath);
    expect(fake.calls).toHaveLength(0);
  });

  it("throws refused for HTTP 401, 403 and 404 and writes no file", async () => {
    for (const status of [401, 403, 404]) {
      const filePath = path.join(dir, `refused-${status}`, "model.onnx");
      const fake = fakeFetch(() => new Response("no access", { status }));
      const error = await failureOf(ensureFile(filePath, URL_A, EXPECTED, { fetch: fake.fetch, log: quiet }));
      expect(error).toBeInstanceOf(ModelDownloadError);
      expect(error).toMatchObject({ kind: "refused" });
      expect((error as Error).message).toContain(`Download refused: HTTP ${status}`);
      expect(existsSync(filePath)).toBe(false);
    }
  });

  it("throws size_mismatch or sha256_mismatch and writes no file", async () => {
    const shortPath = path.join(dir, "short", "model.onnx");
    const short = fakeFetch(() => new Response(BODY.subarray(1), { status: 200 }));
    const sizeError = await failureOf(ensureFile(shortPath, URL_A, EXPECTED, { fetch: short.fetch, log: quiet }));
    expect(sizeError).toMatchObject({ kind: "size_mismatch" });
    expect(existsSync(shortPath)).toBe(false);

    const wrongPath = path.join(dir, "wrong", "model.onnx");
    const wrongBody = new Uint8Array(BODY.byteLength).fill(7);
    const wrong = fakeFetch(() => new Response(wrongBody, { status: 200 }));
    const hashError = await failureOf(ensureFile(wrongPath, URL_A, EXPECTED, { fetch: wrong.fetch, log: quiet }));
    expect(hashError).toMatchObject({ kind: "sha256_mismatch" });
    expect((hashError as Error).message).toContain(BODY_SHA256);
    expect((hashError as Error).message).toContain(sha256Hex(wrongBody));
    expect(existsSync(wrongPath)).toBe(false);
  });

  it("calls fetch with the URL, redirect follow and no credential header", async () => {
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    await ensureFile(path.join(dir, "model.onnx"), URL_A, EXPECTED, { fetch: fake.fetch, log: quiet });
    expect(fake.calls[0]?.url).toBe(URL_A);
    expect(fake.calls[0]?.headers.filter((name) => /authorization|cookie|token|key|secret/i.test(name))).toEqual([]);
    expect(fake.calls[0]?.redirect).toBe("follow");
  });
});

describe("ensureModelFiles", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-help-embeddings-model-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("gets the ONNX file and tokenizer.json of a model into its own folder", async () => {
    const onnxBody = new TextEncoder().encode("onnx");
    const tokenizerBody = new TextEncoder().encode("tokenizer");
    const model: EmbeddingModel = {
      ...MINILM_INT8,
      id: "fake-model",
      onnx: { repoPath: "onnx/model.onnx", bytes: onnxBody.byteLength, sha256: sha256Hex(onnxBody) },
      tokenizer: { repoPath: "tokenizer.json", bytes: tokenizerBody.byteLength, sha256: sha256Hex(tokenizerBody) },
    };
    const fake = fakeFetch((url) => new Response(url.endsWith(".onnx") ? onnxBody : tokenizerBody, { status: 200 }));
    const paths = await ensureModelFiles(model, { fetch: fake.fetch, log: quiet, outDir: dir });
    expect(fake.calls.map((c) => c.url)).toEqual([fileUrl(model, model.onnx), fileUrl(model, model.tokenizer)]);
    expect(path.resolve(paths.onnxPath)).toBe(path.resolve(dir, "fake-model", "model.onnx"));
    expect(path.resolve(paths.tokenizerPath)).toBe(path.resolve(dir, "fake-model", "tokenizer.json"));
    expect(new Uint8Array(await readFile(paths.onnxPath))).toEqual(onnxBody);
  });
});

describe("modelsOfArgs", () => {
  it("gives all models, one model, or an error", () => {
    expect(modelsOfArgs([])).toBe(MODELS);
    expect(modelsOfArgs(["--", "--model", "minilm-l6-v2-int8"])).toEqual([MINILM_INT8]);
    expect(() => modelsOfArgs(["--model", "nope"])).toThrow(/Unknown model/);
    expect(() => modelsOfArgs(["--fast"])).toThrow(/Usage/);
  });
});
