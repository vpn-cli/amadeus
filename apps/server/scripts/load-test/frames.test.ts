// Locked test of subtask S3 (run 20261224-0930-loadtest). The verifier wrote it before the code.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { encodePcm16Wav } from "@amadeus/audio";
import { describe, expect, it } from "vitest";
import { FRAME_MS, FixtureError, firstFrameDueMs, fixtureOffset, framePhaseMs, rampDelayMs, wavToFrames } from "./frames.js";

const SPEECH_NORMAL = fileURLToPath(new URL("../../../../fixtures/audio/speech-normal.wav", import.meta.url));

function ramp(count: number): Int16Array {
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i += 1) samples[i] = (i * 37) % 30000 - 15000;
  return samples;
}

describe("wavToFrames", () => {
  it("gives 665 frames of 640 B for speech-normal.wav", () => {
    const fixture = wavToFrames(new Uint8Array(readFileSync(SPEECH_NORMAL)));
    expect(fixture.frames).toHaveLength(665);
    for (const frame of fixture.frames) expect(frame.byteLength).toBe(640);
    expect(fixture.durationMs).toBe(13300);
  });

  it("gives 2 frames for 800 samples and drops the last part", () => {
    const samples = ramp(800);
    const fixture = wavToFrames(encodePcm16Wav(samples, 16000));
    expect(fixture.frames).toHaveLength(2);
    expect(fixture.durationMs).toBe(40);
    const second = fixture.frames[1];
    if (second === undefined) throw new Error("no second frame");
    const view = new DataView(second.buffer, second.byteOffset, second.byteLength);
    for (let i = 0; i < 320; i += 1) expect(view.getInt16(i * 2, true)).toBe(samples[320 + i]);
  });

  it("throws FixtureError for a 24000 Hz WAV", () => {
    expect(() => wavToFrames(encodePcm16Wav(ramp(2400), 24000))).toThrow(FixtureError);
  });

  it("throws FixtureError for a WAV with 2 channels", () => {
    expect(() => wavToFrames(encodePcm16Wav(ramp(3200), 16000, 2))).toThrow(FixtureError);
  });

  it("throws FixtureError for a WAV with no full frame", () => {
    expect(() => wavToFrames(encodePcm16Wav(ramp(100), 16000))).toThrow(FixtureError);
  });
});

describe("schedule helpers", () => {
  it("has a frame period of 20 ms", () => {
    expect(FRAME_MS).toBe(20);
  });

  it("spreads the frame phase of the calls", () => {
    expect(framePhaseMs(0, 4)).toBe(0);
    expect(framePhaseMs(1, 4)).toBe(5);
    expect(framePhaseMs(3, 4)).toBe(15);
  });

  it("spreads the fixture offset of the calls", () => {
    expect(fixtureOffset(0, 4, 665)).toBe(0);
    expect(fixtureOffset(1, 4, 665)).toBe(166);
    expect(fixtureOffset(3, 4, 665)).toBe(498);
  });

  it("spreads the start of the calls over the ramp", () => {
    expect(rampDelayMs(0, 4, 2000)).toBe(0);
    expect(rampDelayMs(1, 4, 2000)).toBe(500);
  });

  it("puts the first frame on the grid of the call", () => {
    expect(firstFrameDueMs(105, 0, 7)).toBe(107);
    expect(firstFrameDueMs(107, 0, 7)).toBe(107);
    expect(firstFrameDueMs(108, 0, 7)).toBe(127);
  });
});
