// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createLevelTap } from "./level-tap.js";

function fakeContext(samples: number[]) {
  const analyser = {
    fftSize: 0,
    smoothingTimeConstant: 1,
    connect: vi.fn(),
    getFloatTimeDomainData: vi.fn((out: Float32Array) => {
      out.fill(0);
      out.set(samples.slice(0, out.length));
    }),
  };
  const ctx = { createAnalyser: vi.fn(() => analyser) };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  return { ctx, source, analyser };
}

describe("createLevelTap", () => {
  it("connects the source to an analyser in parallel and never connects the analyser onward", () => {
    const { ctx, source, analyser } = fakeContext([]);
    const tap = createLevelTap(
      ctx as unknown as BaseAudioContext,
      source as unknown as AudioNode,
    );
    expect(tap).not.toBeNull();
    expect(source.connect).toHaveBeenCalledTimes(1);
    expect(source.connect).toHaveBeenCalledWith(analyser);
    expect(analyser.connect).not.toHaveBeenCalled();
    expect(analyser.fftSize).toBe(512);
    expect(analyser.smoothingTimeConstant).toBe(0);
  });

  it("reads the RMS of the analyser window", () => {
    const samples = new Array<number>(512).fill(0.5);
    const { ctx, source } = fakeContext(samples);
    const tap = createLevelTap(
      ctx as unknown as BaseAudioContext,
      source as unknown as AudioNode,
    );
    expect(tap?.readRms()).toBeCloseTo(0.5, 6);
  });

  it("disconnects only its own analyser, once, and reads 0 after", () => {
    const { ctx, source, analyser } = fakeContext(new Array<number>(512).fill(0.5));
    const tap = createLevelTap(
      ctx as unknown as BaseAudioContext,
      source as unknown as AudioNode,
    );
    tap?.disconnect();
    tap?.disconnect();
    expect(source.disconnect).toHaveBeenCalledTimes(1);
    expect(source.disconnect).toHaveBeenCalledWith(analyser);
    expect(tap?.readRms()).toBe(0);
  });

  it("returns null if the context cannot create an analyser", () => {
    const source = { connect: vi.fn(), disconnect: vi.fn() };
    const tap = createLevelTap(
      {} as unknown as BaseAudioContext,
      source as unknown as AudioNode,
    );
    expect(tap).toBeNull();
    expect(source.connect).not.toHaveBeenCalled();
  });
});
