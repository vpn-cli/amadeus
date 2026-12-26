// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BARGE_IN_VAD_CONFIG,
  createMicVadDetector,
  type MicVadLike,
} from "./vad-detector.js";

describe("createMicVadDetector", () => {
  it("pins Silero v5 options, shares MediaStream without stopping tracks, and guards lifecycle", async () => {
    const trackStop = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream;
    const fakeAudioCtx = {} as AudioContext;

    const startMock = vi.fn(async () => {});
    const destroyMock = vi.fn(async () => {});
    const fakeMicVad: MicVadLike = {
      start: startMock,
      destroy: destroyMock,
    };

    let capturedOptions: Record<string, unknown> | null = null;
    const createMicVad = vi.fn(async (opts) => {
      capturedOptions = opts as Record<string, unknown>;
      return fakeMicVad;
    });

    const onSpeechStart = vi.fn();
    const onSpeechRealStart = vi.fn();
    const onVADMisfire = vi.fn();
    const onSpeechEnd = vi.fn();

    const detector = await createMicVadDetector({
      stream: fakeStream,
      audioContext: fakeAudioCtx,
      onSpeechStart,
      onSpeechRealStart,
      onVADMisfire,
      onSpeechEnd,
      createMicVad,
    });

    expect(createMicVad).toHaveBeenCalledTimes(1);
    expect(capturedOptions).toMatchObject({
      model: DEFAULT_BARGE_IN_VAD_CONFIG.model,
      positiveSpeechThreshold: 0.65,
      negativeSpeechThreshold: 0.4,
      minSpeechMs: 96,
      redemptionMs: 256,
      preSpeechPadMs: 0,
      baseAssetPath: "/vad/",
      onnxWASMBasePath: "/vad/",
      startOnLoad: false,
      processorType: "AudioWorklet",
      audioContext: fakeAudioCtx,
    });

    const getStream = capturedOptions!.getStream as () => Promise<MediaStream>;
    const pauseStream = capturedOptions!.pauseStream as (
      s: MediaStream,
    ) => Promise<void>;
    const resumeStream = capturedOptions!.resumeStream as (
      s: MediaStream,
    ) => Promise<MediaStream>;

    await expect(getStream()).resolves.toBe(fakeStream);
    await pauseStream(fakeStream);
    await expect(resumeStream(fakeStream)).resolves.toBe(fakeStream);
    expect(trackStop).not.toHaveBeenCalled();

    await detector.start();
    await detector.start();
    expect(startMock).toHaveBeenCalledTimes(1);

    (capturedOptions!.onSpeechStart as () => void)();
    (capturedOptions!.onSpeechRealStart as () => void)();
    (capturedOptions!.onVADMisfire as () => void)();
    (capturedOptions!.onSpeechEnd as (audio: Float32Array) => void)(
      new Float32Array(0),
    );
    expect(onSpeechStart).toHaveBeenCalledTimes(1);
    expect(onSpeechRealStart).toHaveBeenCalledTimes(1);
    expect(onVADMisfire).toHaveBeenCalledTimes(1);
    expect(onSpeechEnd).toHaveBeenCalledTimes(1);

    await detector.destroy();
    await detector.destroy();
    expect(destroyMock).toHaveBeenCalledTimes(1);

    // Callbacks after destroy are ignored.
    (capturedOptions!.onSpeechRealStart as () => void)();
    expect(onSpeechRealStart).toHaveBeenCalledTimes(1);
  });
});
