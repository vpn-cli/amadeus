// Downloads the pinned files of the MiniLM embeddings model from their public host (no API key).
// Run it from the repo root: `pnpm -C apps/server model:embeddings`.
// The files go to apps/server/models/minilm-l6-v2-int8/, which .gitignore and .dockerignore list.
// The script checks the size and the SHA-256 of each file. If a check fails, it deletes the file and
// exits with code 1. It does not load the model: this file does not import the ONNX runtime.
// The Dockerfile runs it in the stage server-deps only with the build argument HELP_EMBEDDINGS=minilm.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_EMBEDDINGS_MODEL_DIR,
  EMBEDDINGS_DOWNLOAD_COMMAND,
  MINILM_FILES,
  MINILM_LICENCE,
  MINILM_REPO,
  MINILM_REVISION,
  minilmFileUrl,
  type PinnedModelFile,
} from "../src/adapters/embeddings/minilm-files.js";

export const DOWNLOAD_EXIT_OK = 0;
export const DOWNLOAD_EXIT_FAILED = 1;
export const DOWNLOAD_EXIT_USAGE = 2;

export type ModelDownloadErrorKind = "refused" | "size_mismatch" | "sha256_mismatch";

export class ModelDownloadError extends Error {
  readonly kind: ModelDownloadErrorKind;

  constructor(kind: ModelDownloadErrorKind, message: string) {
    super(message);
    this.name = "ModelDownloadError";
    this.kind = kind;
  }
}

/** The SHA-256 of the bytes in lower-case hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface DownloadOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly log?: (line: string) => void;
  readonly signal?: AbortSignal;
}

/** The bytes of the file, or null if the file cannot be read. */
async function readIfPresent(filePath: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(filePath));
  } catch {
    return null;
  }
}

/** Deletes the file and its .part file. A file that is absent is not an error. */
async function removeFileAndPart(filePath: string): Promise<void> {
  await rm(filePath, { force: true });
  await rm(`${filePath}.part`, { force: true });
}

/**
 * Returns "present" when the file at filePath has the expected SHA-256, with no fetch call.
 * If not, it fetches the URL 1 time and checks the size and the SHA-256 of the body.
 * If both checks pass, it writes `<filePath>.part`, renames it to filePath and returns "downloaded".
 * If the download fails, it deletes filePath and `<filePath>.part`, then throws.
 */
export async function ensureModelFile(
  filePath: string,
  url: string,
  expected: { readonly bytes: number; readonly sha256: string },
  options: DownloadOptions = {},
): Promise<"present" | "downloaded"> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const log = options.log ?? ((line: string) => console.log(line));
  const signal = options.signal;
  signal?.throwIfAborted();

  const existing = await readIfPresent(filePath);
  if (existing !== null) {
    const actual = sha256Hex(existing);
    if (actual === expected.sha256) {
      log(`Present: ${filePath} (SHA-256 ${actual})`);
      return "present";
    }
    log(`The file ${filePath} has the SHA-256 ${actual}, not ${expected.sha256}. Download it again.`);
  }

  try {
    log(`Download ${url}`);
    // No Authorization header, no cookie and no token: the host is public. The host redirects to a CDN.
    const init: RequestInit = signal === undefined ? { redirect: "follow" } : { redirect: "follow", signal };
    const response = await fetchFn(url, init);
    if (!response.ok) {
      const status = response.statusText === "" ? `${response.status}` : `${response.status} ${response.statusText}`;
      throw new ModelDownloadError("refused", `Download refused: HTTP ${status} for ${url}`);
    }
    const body = new Uint8Array(await response.arrayBuffer());
    signal?.throwIfAborted();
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

    await mkdir(path.dirname(filePath), { recursive: true });
    const partPath = `${filePath}.part`;
    await writeFile(partPath, body, signal === undefined ? {} : { signal });
    await rename(partPath, filePath);
    log(`Saved ${body.byteLength} bytes to ${filePath}`);
    return "downloaded";
  } catch (error) {
    await removeFileAndPart(filePath);
    throw error;
  }
}

/**
 * Makes sure that the ONNX file and tokenizer.json are in the model folder, with the pinned size and SHA-256.
 * It gets the ONNX file first, then tokenizer.json.
 */
export async function ensureEmbeddingsModel(
  options: DownloadOptions & { readonly modelDir?: string; readonly files?: readonly PinnedModelFile[] } = {},
): Promise<{ readonly onnxPath: string; readonly tokenizerPath: string }> {
  const modelDir = options.modelDir ?? DEFAULT_EMBEDDINGS_MODEL_DIR;
  const files = options.files ?? MINILM_FILES;
  const [onnxFile, tokenizerFile] = files;
  if (onnxFile === undefined || tokenizerFile === undefined || files.length !== 2) {
    throw new Error(`Expected 2 model files (the ONNX file, then tokenizer.json), got ${files.length}.`);
  }
  const get = async (file: PinnedModelFile): Promise<string> => {
    const filePath = path.join(modelDir, file.fileName);
    await ensureModelFile(filePath, minilmFileUrl(file), file, options);
    return filePath;
  };
  const onnxPath = await get(onnxFile);
  const tokenizerPath = await get(tokenizerFile);
  return { onnxPath, tokenizerPath };
}

export interface DownloadCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly fetch?: typeof globalThis.fetch;
  readonly modelDir?: string;
}

const USAGE = [
  `Usage: ${EMBEDDINGS_DOWNLOAD_COMMAND} [--help]`,
  `Downloads the pinned files of ${MINILM_REPO} at commit ${MINILM_REVISION} (licence ${MINILM_LICENCE}).`,
  "It checks the size and the SHA-256 of each file. Exit codes: 0 ok, 1 download failed, 2 usage error.",
  "",
].join("\n");

/** The command line of the download. It returns the exit code. */
export async function runDownloadEmbeddingsCli(argv: readonly string[], io: DownloadCliIo): Promise<number> {
  const args = argv.filter((arg) => arg !== "--");
  if (args.length === 1 && args[0] === "--help") {
    io.stdout(USAGE);
    return DOWNLOAD_EXIT_OK;
  }
  if (args.length > 0) {
    io.stderr(`Unknown argument: ${args.join(" ")}\n${USAGE}`);
    return DOWNLOAD_EXIT_USAGE;
  }

  const modelDir = path.resolve(io.modelDir ?? DEFAULT_EMBEDDINGS_MODEL_DIR);
  const log = (line: string): void => io.stdout(`${line}\n`);
  try {
    await ensureEmbeddingsModel({ ...(io.fetch === undefined ? {} : { fetch: io.fetch }), log, modelDir });
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return DOWNLOAD_EXIT_FAILED;
  }
  io.stdout(`Embeddings model ready: ${modelDir}\n`);
  return DOWNLOAD_EXIT_OK;
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain =
  process.platform === "win32"
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;

if (isMain) {
  process.exitCode = await runDownloadEmbeddingsCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
