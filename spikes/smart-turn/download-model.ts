// Gets the pinned Smart Turn model file from its public host (no API key) and checks its SHA-256.
// Script: `pnpm -C spikes/smart-turn model`. The file goes below spikes/smart-turn/out/ (not in git).
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_MODEL_PATH,
  SMART_TURN_MODEL_NAME,
  SMART_TURN_MODEL_SHA256,
  SMART_TURN_MODEL_URL,
} from "./model.js";

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class ModelDownloadError extends Error {
  readonly kind: "refused" | "sha256_mismatch";

  constructor(kind: "refused" | "sha256_mismatch", message: string) {
    super(message);
    this.name = "ModelDownloadError";
    this.kind = kind;
  }
}

export interface EnsureModelOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly expectedSha256?: string;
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
 * Returns the path of a model file with the expected SHA-256.
 * If the file at modelPath is correct, it does not call fetch. If not, it downloads the pinned URL one time,
 * checks the SHA-256 of the body, and writes the file only when the hash is correct.
 */
export async function ensureModel(modelPath: string = DEFAULT_MODEL_PATH, options: EnsureModelOptions = {}): Promise<string> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const expected = options.expectedSha256 ?? SMART_TURN_MODEL_SHA256;
  const log = options.log ?? console.log;

  const existing = await readIfPresent(modelPath);
  if (existing !== null) {
    const actual = sha256Hex(existing);
    if (actual === expected) return modelPath;
    log(`The file ${modelPath} has the SHA-256 ${actual}, not ${expected}. Download it again.`);
  }

  log(`Download ${SMART_TURN_MODEL_NAME} from ${SMART_TURN_MODEL_URL}`);
  // No Authorization header and no token: the host is public. The host redirects to a CDN.
  const response = await fetchFn(SMART_TURN_MODEL_URL, { redirect: "follow" });
  if (!response.ok) {
    const status = response.statusText === "" ? `${response.status}` : `${response.status} ${response.statusText}`;
    throw new ModelDownloadError("refused", `Download refused: HTTP ${status} for ${SMART_TURN_MODEL_URL}`);
  }
  const body = new Uint8Array(await response.arrayBuffer());
  const actual = sha256Hex(body);
  if (actual !== expected) {
    throw new ModelDownloadError(
      "sha256_mismatch",
      `SHA-256 mismatch for ${SMART_TURN_MODEL_URL}: expected ${expected}, got ${actual}`,
    );
  }

  await mkdir(dirname(modelPath), { recursive: true });
  await writeFile(modelPath, body);
  log(`Saved ${body.byteLength} bytes to ${modelPath}`);
  return modelPath;
}

async function main(): Promise<void> {
  const modelPath = await ensureModel();
  const bytes = new Uint8Array(await readFile(modelPath));
  // Import the runtime only here, so that a test of ensureModel does not load the native binding.
  const ort = await import("onnxruntime-node");
  const session = await ort.InferenceSession.create(modelPath);
  console.log(`Model file: ${modelPath}`);
  console.log(`Bytes: ${bytes.byteLength}`);
  console.log(`SHA-256: ${sha256Hex(bytes)}`);
  console.log(`Inputs: ${JSON.stringify(session.inputMetadata)}`);
  console.log(`Outputs: ${JSON.stringify(session.outputMetadata)}`);
  await session.release();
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
