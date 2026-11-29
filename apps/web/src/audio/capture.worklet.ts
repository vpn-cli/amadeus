import { CaptureFramer } from "./capture-framer.js";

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
  private readonly framer: CaptureFramer;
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
    this.framer = new CaptureFramer(rate);

    this.port.onmessage = (event: MessageEvent<CaptureWorkletInboundMessage>) => {
      if (event.data?.type === "stop") {
        this.stopped = true;
        this.framer.reset();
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
    if (channelCount !== this.reportedChannels) {
      this.reportedChannels = channelCount;
      const meta: CaptureWorkletOutboundMessage = {
        type: "meta",
        sampleRate: this.nativeSampleRate,
        channelCount,
      };
      this.port.postMessage(meta);
    }

    const frames = this.framer.process(input);
    for (const frame of frames) {
      const msg: CaptureWorkletOutboundMessage = {
        type: "frame",
        seq: frame.seq,
        pcm16Le: frame.pcm16Le,
      };
      this.port.postMessage(msg, [frame.pcm16Le.buffer]);
    }

    return true;
  }
}

registerProcessor("capture-processor", CaptureProcessor);
