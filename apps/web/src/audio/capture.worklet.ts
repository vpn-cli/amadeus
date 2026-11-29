import {
  createResampler,
  float32ToPcm16LeBytes,
  type StreamingResampler,
} from "@amadeus/audio";

const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES_16K = 320; // 20 ms at 16 kHz = 640 B PCM16LE

export type CaptureWorkletInboundMessage = {
  type: "stop";
};

export type CaptureWorkletOutboundMessage =
  | {
      type: "meta";
      sampleRate: number;
      channelCount: number;
    }
  | {
      type: "frame";
      seq: number;
      pcm16Le: Uint8Array;
    };

class CaptureProcessor extends AudioWorkletProcessor {
  private readonly nativeSampleRate: number;
  private readonly resampler: StreamingResampler;
  private readonly frameBuffer = new Float32Array(FRAME_SAMPLES_16K);
  private frameOffset = 0;
  private nextSeq = 0;
  private monoScratch = new Float32Array(128);
  private reportedChannels = -1;
  private stopped = false;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    const scopeRate = (globalThis as { sampleRate?: number }).sampleRate;
    const optRate = (options?.processorOptions as { sampleRate?: number } | undefined)
      ?.sampleRate;
    const rate =
      typeof scopeRate === "number" && scopeRate > 0
        ? scopeRate
        : typeof optRate === "number" && optRate > 0
          ? optRate
          : 48000;

    this.nativeSampleRate = rate;
    this.resampler = createResampler({
      inputRate: rate,
      outputRate: TARGET_SAMPLE_RATE,
    });

    this.port.onmessage = (event: MessageEvent<CaptureWorkletInboundMessage>) => {
      if (event.data?.type === "stop") {
        this.stopped = true;
        this.frameOffset = 0;
      }
    };
  }

  override process(inputs: Float32Array[][]): boolean {
    if (this.stopped) {
      return false;
    }

    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const firstChannel = input[0];
    if (!firstChannel || firstChannel.length === 0) {
      return true;
    }

    const channelCount = input.length;
    const quantumLength = firstChannel.length;

    if (channelCount !== this.reportedChannels) {
      this.reportedChannels = channelCount;
      const meta: CaptureWorkletOutboundMessage = {
        type: "meta",
        sampleRate: this.nativeSampleRate,
        channelCount,
      };
      this.port.postMessage(meta);
    }

    let mono: Float32Array;
    if (channelCount === 1) {
      mono = firstChannel;
    } else {
      if (this.monoScratch.length < quantumLength) {
        this.monoScratch = new Float32Array(quantumLength);
      }
      for (let i = 0; i < quantumLength; i++) {
        let sum = 0;
        for (let ch = 0; ch < channelCount; ch++) {
          sum += input[ch]?.[i] ?? 0;
        }
        this.monoScratch[i] = sum / channelCount;
      }
      mono = this.monoScratch.subarray(0, quantumLength);
    }

    const resampled = this.resampler.process(mono);
    let readIdx = 0;
    while (readIdx < resampled.length) {
      const space = FRAME_SAMPLES_16K - this.frameOffset;
      const toCopy = Math.min(space, resampled.length - readIdx);
      this.frameBuffer.set(
        resampled.subarray(readIdx, readIdx + toCopy),
        this.frameOffset,
      );
      this.frameOffset += toCopy;
      readIdx += toCopy;

      if (this.frameOffset === FRAME_SAMPLES_16K) {
        const pcm16Le = float32ToPcm16LeBytes(this.frameBuffer);
        const seq = this.nextSeq++;
        const msg: CaptureWorkletOutboundMessage = {
          type: "frame",
          seq,
          pcm16Le,
        };
        this.port.postMessage(msg, [pcm16Le.buffer]);
        this.frameOffset = 0;
      }
    }

    return true;
  }
}

registerProcessor("capture-processor", CaptureProcessor);
