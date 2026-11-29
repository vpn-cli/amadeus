import {
  createResampler,
  float32ToPcm16LeBytes,
  type StreamingResampler,
} from "@amadeus/audio";

export const CAPTURE_TARGET_SAMPLE_RATE = 16000;
export const CAPTURE_FRAME_SAMPLES = 320; // 20 ms at 16 kHz = 640 B PCM16LE

export interface CaptureFrameChunk {
  readonly seq: number;
  readonly pcm16Le: Uint8Array;
}

/**
 * Downmixes 1 or more input channels to a single mono Float32Array by averaging
 * across channels at each sample index.
 */
export function downmixToMono(
  channels: readonly Float32Array[],
  scratch?: Float32Array,
): Float32Array {
  const channelCount = channels.length;
  if (channelCount === 0) {
    return new Float32Array(0);
  }
  const firstChannel = channels[0];
  if (!firstChannel || firstChannel.length === 0) {
    return new Float32Array(0);
  }
  if (channelCount === 1) {
    return firstChannel;
  }

  const length = firstChannel.length;
  const out =
    scratch && scratch.length >= length ? scratch : new Float32Array(length);

  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (let ch = 0; ch < channelCount; ch++) {
      sum += channels[ch]?.[i] ?? 0;
    }
    out[i] = sum / channelCount;
  }

  return out.length === length ? out : out.subarray(0, length);
}

/**
 * Pure streaming capture framer: downmixes multi-channel input to mono,
 * resamples from inputSampleRate to 16,000 Hz, and emits exact 640 B (20 ms)
 * PCM16LE frames with monotonic 0-based seq numbers.
 */
export class CaptureFramer {
  readonly inputSampleRate: number;
  readonly #resampler: StreamingResampler;
  readonly #frameBuffer = new Float32Array(CAPTURE_FRAME_SAMPLES);
  #frameOffset = 0;
  #nextSeq = 0;
  #monoScratch = new Float32Array(128);

  constructor(inputSampleRate: number) {
    this.inputSampleRate = inputSampleRate;
    this.#resampler = createResampler({
      inputRate: inputSampleRate,
      outputRate: CAPTURE_TARGET_SAMPLE_RATE,
    });
  }

  process(channels: readonly Float32Array[]): CaptureFrameChunk[] {
    const firstChannel = channels[0];
    if (!firstChannel || firstChannel.length === 0) {
      return [];
    }

    if (channels.length > 1 && this.#monoScratch.length < firstChannel.length) {
      this.#monoScratch = new Float32Array(firstChannel.length);
    }

    const mono = downmixToMono(channels, this.#monoScratch);
    const resampled = this.#resampler.process(mono);
    const frames: CaptureFrameChunk[] = [];

    let readIdx = 0;
    while (readIdx < resampled.length) {
      const space = CAPTURE_FRAME_SAMPLES - this.#frameOffset;
      const toCopy = Math.min(space, resampled.length - readIdx);
      this.#frameBuffer.set(
        resampled.subarray(readIdx, readIdx + toCopy),
        this.#frameOffset,
      );
      this.#frameOffset += toCopy;
      readIdx += toCopy;

      if (this.#frameOffset === CAPTURE_FRAME_SAMPLES) {
        const pcm16Le = float32ToPcm16LeBytes(this.#frameBuffer);
        frames.push({
          seq: this.#nextSeq++,
          pcm16Le,
        });
        this.#frameOffset = 0;
      }
    }

    return frames;
  }

  reset(): void {
    this.#resampler.reset();
    this.#frameOffset = 0;
    this.#nextSeq = 0;
    this.#frameBuffer.fill(0);
  }
}
