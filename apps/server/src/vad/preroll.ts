export const DEFAULT_PREROLL_MS = 500;
export const DEFAULT_PRE_PAD_MS = 100;
export const MIC_FRAME_MS = 20;
export const DEFAULT_PREROLL_MAX_FRAMES = DEFAULT_PREROLL_MS / MIC_FRAME_MS; // 25 frames
export const DEFAULT_PRE_PAD_FRAMES = DEFAULT_PRE_PAD_MS / MIC_FRAME_MS; // 5 frames

export interface CachedMicFrame {
  readonly seq: number;
  readonly frame: Uint8Array;
}

/**
 * Computes the frame sequence number at `start - 100 ms` (clamped at 0).
 */
export function computePrerollStartSeq(
  startSeq: number,
  prePadFrames = DEFAULT_PRE_PAD_FRAMES,
): number {
  return Math.max(0, startSeq - prePadFrames);
}

/**
 * Pure bounded ring buffer holding the most recent 500 ms (25 x 20 ms) of mic frames
 * for bursting `(start - 100 ms)..confirm` to STT on speech confirmation.
 */
export class PreRollRing {
  readonly #maxFrames: number;
  readonly #frames: CachedMicFrame[] = [];

  constructor(maxFrames = DEFAULT_PREROLL_MAX_FRAMES) {
    if (!Number.isInteger(maxFrames) || maxFrames <= 0) {
      throw new RangeError(`maxFrames must be positive integer, got ${maxFrames}`);
    }
    this.#maxFrames = maxFrames;
  }

  get size(): number {
    return this.#frames.length;
  }

  push(seq: number, frame: Uint8Array): void {
    this.#frames.push({ seq, frame: frame.slice() });
    if (this.#frames.length > this.#maxFrames) {
      this.#frames.shift();
    }
  }

  /**
   * Returns all cached frames with `seq >= fromSeq` in ascending order.
   */
  burstFrom(fromSeq: number): readonly CachedMicFrame[] {
    const out: CachedMicFrame[] = [];
    for (const entry of this.#frames) {
      if (entry.seq >= fromSeq) {
        out.push(entry);
      }
    }
    return out;
  }

  getFrame(seq: number): Uint8Array | undefined {
    for (const entry of this.#frames) {
      if (entry.seq === seq) {
        return entry.frame;
      }
    }
    return undefined;
  }

  clear(): void {
    this.#frames.length = 0;
  }
}
