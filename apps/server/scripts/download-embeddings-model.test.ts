// Locked test of subtask S3 (run 20261226-1457-embsrv). The verifier wrote it before the code.
// The download of the pinned model files with a fake fetch function and temp folders:
// no server, no network, no model file, and no write to the default model folder.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MINILM_ONNX_FILE,
  MINILM_TOKENIZER_FILE,
  minilmFileUrl,
  type PinnedModelFile,
} from "../src/adapters/embeddings/minilm-files.js";
import {
  DOWNLOAD_EXIT_FAILED,
  DOWNLOAD_EXIT_OK,
  DOWNLOAD_EXIT_USAGE,
  ensureEmbeddingsModel,
  ensureModelFile,
  ModelDownloadError,
  runDownloadEmbeddingsCli,
  sha256Hex,
} from "./download-embeddings-model.js";

const BODY = new TextEncoder().encode("fake model bytes for the test");
const BODY_SHA256 = createHash("sha256").update(BODY).digest("hex");
const EXPECTED = { bytes: BODY.byteLength, sha256: BODY_SHA256 };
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

describe("sha256Hex", () => {
  it("gives the SHA-256 in lower-case hex", () => {
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(BODY)).toBe(BODY_SHA256);
  });
});

describe("ensureModelFile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-embeddings-download-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("(a) writes a correct body into a new folder and returns downloaded", async () => {
    const filePath = path.join(dir, "new-folder", "model.onnx");
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    expect(await ensureModelFile(filePath, URL_A, EXPECTED, { fetch: fake.fetch, log: quiet })).toBe("downloaded");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.url).toBe(URL_A);
    expect(new Uint8Array(await readFile(filePath))).toEqual(BODY);
    expect(existsSync(`${filePath}.part`)).toBe(false);
  });

  it("(b) returns present and does not call fetch when the file has the expected SHA-256", async () => {
    const filePath = path.join(dir, "model.onnx");
    await writeFile(filePath, BODY);
    const fake = fakeFetch(() => {
      throw new Error("fetch must not be called");
    });
    expect(await ensureModelFile(filePath, URL_A, EXPECTED, { fetch: fake.fetch, log: quiet })).toBe("present");
    expect(fake.calls).toHaveLength(0);
  });

  it("(c) throws kind refused for HTTP 401, 403 and 404 and leaves no file", async () => {
    for (const status of [401, 403, 404]) {
      const filePath = path.join(dir, `refused-${status}`, "model.onnx");
      const fake = fakeFetch(() => new Response("no access", { status }));
      const error = await failureOf(ensureModelFile(filePath, URL_A, EXPECTED, { fetch: fake.fetch, log: quiet }));
      expect(error).toBeInstanceOf(ModelDownloadError);
      expect(error).toMatchObject({ kind: "refused" });
      expect((error as Error).message).toContain(`Download refused: HTTP ${status}`);
      expect(existsSync(filePath)).toBe(false);
      expect(existsSync(`${filePath}.part`)).toBe(false);
    }
  });

  it("(d) throws size_mismatch or sha256_mismatch, and leaves neither the file nor the .part file", async () => {
    const shortPath = path.join(dir, "short", "model.onnx");
    const short = fakeFetch(() => new Response(BODY.subarray(1), { status: 200 }));
    const sizeError = await failureOf(ensureModelFile(shortPath, URL_A, EXPECTED, { fetch: short.fetch, log: quiet }));
    expect(sizeError).toBeInstanceOf(ModelDownloadError);
    expect(sizeError).toMatchObject({ kind: "size_mismatch" });
    expect((sizeError as Error).message).toContain("Size mismatch");
    expect(existsSync(shortPath)).toBe(false);
    expect(existsSync(`${shortPath}.part`)).toBe(false);

    const wrongPath = path.join(dir, "wrong", "model.onnx");
    const wrongBody = new Uint8Array(BODY.byteLength).fill(7);
    const wrong = fakeFetch(() => new Response(wrongBody, { status: 200 }));
    const hashError = await failureOf(ensureModelFile(wrongPath, URL_A, EXPECTED, { fetch: wrong.fetch, log: quiet }));
    expect(hashError).toBeInstanceOf(ModelDownloadError);
    expect(hashError).toMatchObject({ kind: "sha256_mismatch" });
    expect((hashError as Error).message).toContain("SHA-256 mismatch");
    expect(existsSync(wrongPath)).toBe(false);
    expect(existsSync(`${wrongPath}.part`)).toBe(false);
  });

  it("(d) deletes a wrong file that was there before, when the new download fails", async () => {
    for (const [name, body, kind] of [
      ["stale-short.onnx", BODY.subarray(2), "size_mismatch"],
      ["stale-wrong.onnx", new Uint8Array(BODY.byteLength).fill(9), "sha256_mismatch"],
    ] as const) {
      const filePath = path.join(dir, name);
      await writeFile(filePath, "old wrong bytes");
      await writeFile(`${filePath}.part`, "old partial bytes");
      const fake = fakeFetch(() => new Response(body, { status: 200 }));
      const error = await failureOf(ensureModelFile(filePath, URL_A, EXPECTED, { fetch: fake.fetch, log: quiet }));
      expect(error).toMatchObject({ kind });
      expect(fake.calls).toHaveLength(1);
      expect(existsSync(filePath), name).toBe(false);
      expect(existsSync(`${filePath}.part`), name).toBe(false);
    }
  });
});

describe("ensureEmbeddingsModel", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-embeddings-model-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("(e) fetches the 2 pinned URLs, ONNX file first, with redirect follow and no credential header", async () => {
    const onnxBody = new TextEncoder().encode("onnx bytes");
    const tokenizerBody = new TextEncoder().encode("tokenizer bytes");
    // The pinned paths with test bodies: the URLs stay the pinned URLs.
    const files: readonly PinnedModelFile[] = [
      { ...MINILM_ONNX_FILE, bytes: onnxBody.byteLength, sha256: sha256Hex(onnxBody) },
      { ...MINILM_TOKENIZER_FILE, bytes: tokenizerBody.byteLength, sha256: sha256Hex(tokenizerBody) },
    ];
    const fake = fakeFetch((url) => new Response(url.endsWith(".onnx") ? onnxBody : tokenizerBody, { status: 200 }));
    const paths = await ensureEmbeddingsModel({ fetch: fake.fetch, log: quiet, modelDir: dir, files });
    expect(fake.calls.map((c) => c.url)).toEqual([minilmFileUrl(MINILM_ONNX_FILE), minilmFileUrl(MINILM_TOKENIZER_FILE)]);
    expect(fake.calls.map((c) => c.url)).toEqual([
      "https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/1110a243fdf4706b3f48f1d95db1a4f5529b4d41/onnx/model_quint8_avx2.onnx",
      "https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/1110a243fdf4706b3f48f1d95db1a4f5529b4d41/tokenizer.json",
    ]);
    for (const call of fake.calls) {
      expect(call.redirect).toBe("follow");
      expect(call.headers.filter((name) => /authorization|cookie|token|key|secret/i.test(name))).toEqual([]);
    }
    expect(paths).toEqual({
      onnxPath: path.join(dir, "model_quint8_avx2.onnx"),
      tokenizerPath: path.join(dir, "tokenizer.json"),
    });
    expect(new Uint8Array(await readFile(paths.onnxPath))).toEqual(onnxBody);
    expect(new Uint8Array(await readFile(paths.tokenizerPath))).toEqual(tokenizerBody);
  });
});

describe("runDownloadEmbeddingsCli", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-embeddings-cli-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function io(fetch: typeof globalThis.fetch) {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), fetch, modelDir: dir },
    };
  }

  it("has the exit codes 0, 1 and 2", () => {
    expect([DOWNLOAD_EXIT_OK, DOWNLOAD_EXIT_FAILED, DOWNLOAD_EXIT_USAGE]).toEqual([0, 1, 2]);
  });

  it("(f) returns 1 for a size mismatch, prints Size mismatch to stderr, and leaves no target file", async () => {
    const fake = fakeFetch(() => new Response(BODY, { status: 200 }));
    const run = io(fake.fetch);
    expect(await runDownloadEmbeddingsCli([], run.io)).toBe(1);
    expect(run.err.join("")).toContain("Size mismatch");
    expect(fake.calls[0]?.url).toBe(minilmFileUrl(MINILM_ONNX_FILE));
    expect(existsSync(path.join(dir, "model_quint8_avx2.onnx"))).toBe(false);
    expect(existsSync(path.join(dir, "model_quint8_avx2.onnx.part"))).toBe(false);
  });

  it("(g) returns 2 for an unknown argument and 0 for --help, with no fetch call", async () => {
    const fake = fakeFetch(() => {
      throw new Error("fetch must not be called");
    });
    const bad = io(fake.fetch);
    expect(await runDownloadEmbeddingsCli(["--nope"], bad.io)).toBe(2);
    expect(bad.err.join("")).not.toBe("");
    const help = io(fake.fetch);
    expect(await runDownloadEmbeddingsCli(["--help"], help.io)).toBe(0);
    expect(help.out.join("")).not.toBe("");
    const dashes = io(fake.fetch);
    expect(await runDownloadEmbeddingsCli(["--", "--help"], dashes.io)).toBe(0);
    expect(fake.calls).toHaveLength(0);
  });

  it("returns 1 for a refused download and prints the HTTP status to stderr", async () => {
    const refused = fakeFetch(() => new Response("no", { status: 403 }));
    const run = io(refused.fetch);
    expect(await runDownloadEmbeddingsCli([], run.io)).toBe(1);
    expect(run.err.join("")).toContain("Download refused: HTTP 403");
    expect(existsSync(path.join(dir, "model_quint8_avx2.onnx"))).toBe(false);
  });
});
