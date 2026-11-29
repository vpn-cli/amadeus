import type { SessionConfig } from "../../session/types.js";
import type { ClipAssetKind, ClipSource } from "../types.js";
import { makeTonePcm24k } from "./fake-tts.js";

/**
 * Generates deterministic 24 kHz mono PCM16LE tone buffers sized to SessionConfig.clips.
 */
export class ToneClipSource implements ClipSource {
  readonly #clips: Readonly<Record<ClipAssetKind, Uint8Array>>;

  constructor(clips: SessionConfig["clips"]) {
    this.#clips = {
      ack: makeTonePcm24k(clips.ack.bytes, 330, 1100),
      fallback: makeTonePcm24k(clips.fallback.bytes, 220, 1100),
      goodbye: makeTonePcm24k(clips.goodbye.bytes, 262, 1100),
    };
  }

  getClip(kind: ClipAssetKind): Uint8Array {
    return this.#clips[kind];
  }
}
