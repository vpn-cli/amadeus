import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ClipAssetKind, ClipSource } from "../types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CLIPS_DIR = path.resolve(__dirname, "../../assets/clips");

const CLIP_FILENAMES: Readonly<Record<ClipAssetKind, string>> = {
  ack: "one-moment.pcm",
  fallback: "fallback.pcm",
  goodbye: "goodbye.pcm",
};

/** The file name of the agent error clip (24 kHz mono PCM16LE). */
export const AGENT_ERROR_CLIP_FILENAME = "fallback-error.pcm";

/**
 * Loads the agent error clip from `<clipsDir>/fallback-error.pcm`.
 * It gives undefined when the file is not there or has 0 bytes. Then the
 * present fallback clip stays the default.
 */
export function loadAgentErrorClip(
  clipsDir: string = DEFAULT_CLIPS_DIR,
): Uint8Array | undefined {
  const filePath = path.join(clipsDir, AGENT_ERROR_CLIP_FILENAME);
  if (!existsSync(filePath)) {
    return undefined;
  }
  const bytes = new Uint8Array(readFileSync(filePath));
  return bytes.byteLength > 0 ? bytes : undefined;
}

/**
 * Loads pre-rendered 24 kHz mono PCM16LE clips into memory from disk.
 */
export class FileClipSource implements ClipSource {
  readonly #clips: Readonly<Record<ClipAssetKind, Uint8Array>>;

  constructor(clipsDir = DEFAULT_CLIPS_DIR) {
    this.#clips = {
      ack: new Uint8Array(
        readFileSync(path.join(clipsDir, CLIP_FILENAMES.ack)),
      ),
      fallback: new Uint8Array(
        readFileSync(path.join(clipsDir, CLIP_FILENAMES.fallback)),
      ),
      goodbye: new Uint8Array(
        readFileSync(path.join(clipsDir, CLIP_FILENAMES.goodbye)),
      ),
    };
  }

  getClip(kind: ClipAssetKind): Uint8Array {
    return this.#clips[kind];
  }
}
