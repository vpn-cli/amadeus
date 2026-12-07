import type { RealTimeVADOptions } from "@ricky0123/vad-web";

export const DEFAULT_BARGE_IN_VAD_CONFIG = {
  model: "v5" as const,
  positiveSpeechThreshold: 0.65,
  negativeSpeechThreshold: 0.4,
  minSpeechMs: 96,
  redemptionMs: 256,
  preSpeechPadMs: 0,
  baseAssetPath: "/vad/",
  onnxWASMBasePath: "/vad/",
} as const;

export interface ClientVadDetector {
  start(): Promise<void>;
  destroy(): Promise<void>;
}

export interface MicVadLike {
  start(): Promise<void>;
  destroy(): Promise<void>;
}

export type CreateMicVadFn = (
  options: Partial<RealTimeVADOptions>,
) => Promise<MicVadLike>;

export interface CreateMicVadDetectorOptions {
  readonly stream: MediaStream;
  readonly audioContext?: AudioContext;
  readonly onSpeechStart: () => void;
  readonly onSpeechRealStart: () => void;
  readonly onVADMisfire: () => void;
  readonly onSpeechEnd?: () => void;
  readonly createMicVad?: CreateMicVadFn;
}

async function defaultCreateMicVad(
  options: Partial<RealTimeVADOptions>,
): Promise<MicVadLike> {
  const { MicVAD } = await import("@ricky0123/vad-web");
  return MicVAD.new(options);
}

/**
 * Wraps @ricky0123/vad-web MicVAD sharing the call MediaStream and AudioContext.
 */
export async function createMicVadDetector(
  options: CreateMicVadDetectorOptions,
): Promise<ClientVadDetector> {
  const createMicVad = options.createMicVad ?? defaultCreateMicVad;
  let started = false;
  let destroyed = false;

  const vadOptions: Partial<RealTimeVADOptions> = {
    model: DEFAULT_BARGE_IN_VAD_CONFIG.model,
    positiveSpeechThreshold:
      DEFAULT_BARGE_IN_VAD_CONFIG.positiveSpeechThreshold,
    negativeSpeechThreshold:
      DEFAULT_BARGE_IN_VAD_CONFIG.negativeSpeechThreshold,
    minSpeechMs: DEFAULT_BARGE_IN_VAD_CONFIG.minSpeechMs,
    redemptionMs: DEFAULT_BARGE_IN_VAD_CONFIG.redemptionMs,
    preSpeechPadMs: DEFAULT_BARGE_IN_VAD_CONFIG.preSpeechPadMs,
    baseAssetPath: DEFAULT_BARGE_IN_VAD_CONFIG.baseAssetPath,
    onnxWASMBasePath: DEFAULT_BARGE_IN_VAD_CONFIG.onnxWASMBasePath,
    startOnLoad: false,
    processorType: "AudioWorklet",
    ...(options.audioContext !== undefined
      ? { audioContext: options.audioContext }
      : {}),
    getStream: async () => options.stream,
    pauseStream: async () => {},
    resumeStream: async () => options.stream,
    ortConfig: (ort) => {
      ort.env.logLevel = "error";
      ort.env.wasm.numThreads = 1;
    },
    onSpeechStart: () => {
      if (!destroyed) {
        options.onSpeechStart();
      }
    },
    onSpeechRealStart: () => {
      if (!destroyed) {
        options.onSpeechRealStart();
      }
    },
    onVADMisfire: () => {
      if (!destroyed) {
        options.onVADMisfire();
      }
    },
    onSpeechEnd: () => {
      if (!destroyed) {
        options.onSpeechEnd?.();
      }
    },
  };

  const micVad = await createMicVad(vadOptions);

  return {
    async start(): Promise<void> {
      if (destroyed || started) {
        return;
      }
      started = true;
      await micVad.start();
    },
    async destroy(): Promise<void> {
      if (destroyed) {
        return;
      }
      destroyed = true;
      if (!started) {
        return;
      }
      await micVad.destroy();
    },
  };
}
