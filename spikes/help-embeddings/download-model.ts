// Gets the pinned model files from their public host (no API key) and checks the SHA-256 of each.
// Script: `pnpm -C spikes/help-embeddings model` (all models) or with `--model <id>` (one model).
// The files go below spikes/help-embeddings/out/<model id>/ (not in git). Only the ONNX file and
// tokenizer.json are downloaded. No script of the model repo is downloaded or run.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fileUrl, localPath, modelById, MODELS, OUT_DIR, type EmbeddingModel, type PinnedFile } from "./models.js";

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class ModelDownloadError extends Error {
  readonly kind: "refused" | "sha256_mismatch" | "size_mismatch";

  constructor(kind: "refused" | "sha256_mismatch" | "size_mismatch", message: string) {
    super(message);
    this.name = "ModelDownloadError";
    this.kind = kind;
  }
}

export interface EnsureFileOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly log?: (message: string) => void;
}

/** The bytes of the file, or null if the file cannot be read. */
async function readIfPresent(filePath: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(filePath));
  } catch {
    return null;
  }
}

/**
 * Returns filePath when the file there has the expected SHA-256.
 * If not, it downloads the URL one time, checks the size and the SHA-256 of the body,
 * and writes the file only when both are correct.
 */
export async function ensureFile(
  filePath: string,
  url: string,
  expected: { readonly sha256: string; readonly bytes: number },
  options: EnsureFileOptions = {},
): Promise<string> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const log = options.log ?? console.log;

  const existing = await readIfPresent(filePath);
  if (existing !== null) {
    const actual = sha256Hex(existing);
    if (actual === expected.sha256) return filePath;
    log(`The file ${filePath} has the SHA-256 ${actual}, not ${expected.sha256}. Download it again.`);
  }

  log(`Download ${url}`);
  // No Authorization header, no cookie and no token: the host is public. The host redirects to a CDN.
  const response = await fetchFn(url, { redirect: "follow" });
  if (!response.ok) {
    const status = response.statusText === "" ? `${response.status}` : `${response.status} ${response.statusText}`;
    throw new ModelDownloadError("refused", `Download refused: HTTP ${status} for ${url}`);
  }
  const body = new Uint8Array(await response.arrayBuffer());
  if (body.byteLength !== expected.bytes) {
    throw new ModelDownloadError(
      "size_mismatch",
      `Size mismatch for ${url}: expected ${expected.bytes} bytes, got ${body.byteLength} bytes`,
    );
  }
  const actual = sha256Hex(body);
  if (actual !== expected.sha256) {
    throw new ModelDownloadError("sha256_mismatch", `SHA-256 mismatch for ${url}: expected ${expected.sha256}, got ${actual}`);
  }

  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, body);
  log(`Saved ${body.byteLength} bytes to ${filePath}`);
  return filePath;
}

/** Makes sure that the ONNX file and tokenizer.json of a model are below outDir, with the pinned SHA-256. */
export async function ensureModelFiles(
  model: EmbeddingModel,
  options: EnsureFileOptions & { readonly outDir?: string } = {},
): Promise<{ readonly onnxPath: string; readonly tokenizerPath: string }> {
  const outDir = options.outDir ?? OUT_DIR;
  const get = (file: PinnedFile): Promise<string> =>
    ensureFile(localPath(model, file, outDir), fileUrl(model, file), file, options);
  const onnxPath = await get(model.onnx);
  const tokenizerPath = await get(model.tokenizer);
  return { onnxPath, tokenizerPath };
}

/** The models of the arguments: `--model <id>` gives one model, no argument gives all models. */
export function modelsOfArgs(argv: readonly string[]): readonly EmbeddingModel[] {
  const args = argv.filter((a) => a !== "--");
  if (args.length === 0) return MODELS;
  if (args.length === 2 && args[0] === "--model") {
    const model = modelById(args[1] ?? "");
    if (model === undefined) {
      throw new Error(`Unknown model ${JSON.stringify(args[1])}. Known models: ${MODELS.map((m) => m.id).join(", ")}.`);
    }
    return [model];
  }
  throw new Error(`Usage: pnpm -C spikes/help-embeddings model [--model <id>]. Got: ${args.join(" ")}`);
}

async function main(): Promise<void> {
  const models = modelsOfArgs(process.argv.slice(2));
  // Import the runtime only here, so that a test of ensureFile does not load the native binding.
  const ort = await import("onnxruntime-node");
  for (const model of models) {
    const { onnxPath, tokenizerPath } = await ensureModelFiles(model);
    const session = await ort.InferenceSession.create(onnxPath, { intraOpNumThreads: 1, interOpNumThreads: 1 });
    console.log(`Model: ${model.id} (${model.name})`);
    console.log(`ONNX file: ${resolve(onnxPath)}, ${model.onnx.bytes} bytes, SHA-256 ${model.onnx.sha256}`);
    console.log(`Tokenizer file: ${resolve(tokenizerPath)}, ${model.tokenizer.bytes} bytes, SHA-256 ${model.tokenizer.sha256}`);
    console.log(`Inputs: ${JSON.stringify(session.inputMetadata)}`);
    console.log(`Outputs: ${JSON.stringify(session.outputMetadata)}`);
    await session.release();
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main().then(
    () => {
      process.exitCode = 0;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
