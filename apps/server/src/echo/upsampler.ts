import { MIC_FRAME_BYTES } from "@amadeus/protocol";

export const INPUT_SAMPLES_PER_FRAME = MIC_FRAME_BYTES / 2; // 320 @ 16 kHz (20 ms)
export const OUTPUT_SAMPLES_PER_FRAME = 480; // 480 @ 24 kHz (20 ms)
export const OUTPUT_FRAME_BYTES = OUTPUT_SAMPLES_PER_FRAME * 2; // 960 bytes

/**
 * Stateful 16 kHz -> 24 kHz linear interpolator for 20 ms PCM16LE mono frames.
 *
 * Output grid: evaluates at t = (2m - 1) / 3 input samples (shifted by -1/3 input
 * sample = -0.5 output sample = 20.833 us relative to t = 2m/3), mapping each
 * pair (x[2j], x[2j+1]) to 3 output samples ending directly on x[2j+1]. Thus the
 * end of each 320-sample frame needs no lookahead sample from the next frame,
 * while `#prevSample` carries x[319] across frame boundaries. Only output sample
 * m = 0 clamps `prev = x[0]` because x[-1] does not exist.
 */
export class EchoUpsampler16kTo24k {
  #prevSample: number | null = null;

  reset(): void {
    this.#prevSample = null;
  }

  upsample(pcm16Frame: Uint8Array): Uint8Array {
    if (pcm16Frame.byteLength !== MIC_FRAME_BYTES) {
      throw new RangeError(
        `Expected ${MIC_FRAME_BYTES}-byte 16 kHz PCM16LE frame, got ${pcm16Frame.byteLength}`,
      );
    }

    const inView = new DataView(
      pcm16Frame.buffer,
      pcm16Frame.byteOffset,
      pcm16Frame.byteLength,
    );
    const out = new Uint8Array(OUTPUT_FRAME_BYTES);
    const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);

    let prev = this.#prevSample ?? inView.getInt16(0, true);
    let outIdx = 0;

    for (let i = 0; i < INPUT_SAMPLES_PER_FRAME; i += 2) {
      const curr = inView.getInt16(i * 2, true);
      const next = inView.getInt16((i + 1) * 2, true);

      const s0 = Math.round((prev + 2 * curr) / 3);
      const s1 = Math.round((2 * curr + next) / 3);
      const s2 = next;

      outView.setInt16(outIdx * 2, s0, true);
      outView.setInt16((outIdx + 1) * 2, s1, true);
      outView.setInt16((outIdx + 2) * 2, s2, true);

      outIdx += 3;
      prev = next;
    }

    this.#prevSample = prev;
    return out;
  }
}
