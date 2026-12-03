import { readFileSync } from "node:fs";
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
