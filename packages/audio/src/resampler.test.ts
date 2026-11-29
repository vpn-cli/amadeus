import { describe, expect, it } from "vitest";
import {
  createResampler,
  float32ToInt16,
  float32ToPcm16LeBytes,
  int16ToFloat32,
  pcm16LeBytesToFloat32,
} from "./resampler.js";

function singleBinDftMagnitude(
  samples: ArrayLike<number>,
  sampleRate: number,
  targetHz: number,
): number {
  const n = samples.length;
  if (n === 0) {
    return 0;
  }
  const omega = (2 * Math.PI * targetHz) / sampleRate;
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const x = samples[i] ?? 0;
    const angle = omega * i;
    re += x * Math.cos(angle);
    im -= x * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / n;
}

function estimateFrequencyZeroCrossing(
  samples: ArrayLike<number>,
  sampleRate: number,
): number {
  let firstCross = -1;
  let lastCross = -1;
  let cycles = 0;

  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1] ?? 0;
    const curr = samples[i] ?? 0;
    if (prev <= 0 && curr > 0) {
      const frac = -prev / (curr - prev);
      const pos = i - 1 + frac;
      if (firstCross < 0) {
        firstCross = pos;
      } else {
        cycles += 1;
      }
      lastCross = pos;
    }
  }

  if (cycles === 0 || lastCross <= firstCross) {
    return 0;
  }
  return (cycles * sampleRate) / (lastCross - firstCross);
}

function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while ((j & bit) !== 0) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      const ti = im[i]!;
      re[i] = re[j]!;
      im[i] = im[j]!;
      re[j] = tr;
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const halfLen = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);

    for (let start = 0; start < n; start += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < halfLen; k++) {
        const even = start + k;
        const odd = even + halfLen;
        const oddRe = re[odd]!;
        const oddIm = im[odd]!;
        const tRe = wRe * oddRe - wIm * oddIm;
        const tIm = wRe * oddIm + wIm * oddRe;

        re[odd] = re[even]! - tRe;
        im[odd] = im[even]! - tIm;
        re[even] = re[even]! + tRe;
        im[even] = im[even]! + tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

function findLargestNonDcPeakHannFft(
  samples: ArrayLike<number>,
  sampleRate: number,
  fftSize: number,
): { peakFreqHz: number; peakAmplitude: number } {
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  let windowSum = 0;
  for (let i = 0; i < fftSize; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize));
    windowSum += w;
    re[i] = (samples[i] ?? 0) * w;
  }
  fftInPlace(re, im);

  const half = fftSize >> 1;
  let peakBin = 3;
  let peakAmplitude = -1;
  for (let k = 3; k <= half; k++) {
    const mag = Math.hypot(re[k]!, im[k]!);
    const amp = k === half ? mag / windowSum : (2 * mag) / windowSum;
    if (amp > peakAmplitude) {
      peakAmplitude = amp;
      peakBin = k;
    }
  }

  return {
    peakFreqHz: (peakBin * sampleRate) / fftSize,
    peakAmplitude,
  };
}

function generateSine(
  freqHz: number,
  sampleRate: number,
  numSamples: number,
  amplitude = 0.8,
): Float32Array {
  const out = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function processInBlocks(
  resampler: ReturnType<typeof createResampler>,
  signal: Float32Array,
  blockSize = 128,
): Float32Array {
  const chunks: Float32Array[] = [];
  let total = 0;
  for (let offset = 0; offset < signal.length; offset += blockSize) {
    const out = resampler.process(
      signal.subarray(offset, Math.min(offset + blockSize, signal.length)),
    );
    chunks.push(out);
    total += out.length;
  }
  const joined = new Float32Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    joined.set(chunk, pos);
    pos += chunk.length;
  }
  return joined;
}

function computeRms(samples: Float32Array): number {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / Math.max(1, samples.length));
}

describe("streaming resampler and DataView PCM16LE helpers", () => {
  it.each([48000, 44100])(
    "preserves 1 kHz sine frequency when resampling from %i Hz to 16000 Hz",
    (inputRate) => {
      const resampler = createResampler({ inputRate, outputRate: 16000 });
      const input = generateSine(1000, inputRate, inputRate);
      const output = processInBlocks(resampler, input, 128);

      const steady = output.subarray(64);
      const zcFreq = estimateFrequencyZeroCrossing(steady, 16000);
      const magAt1k = singleBinDftMagnitude(steady, 16000, 1000);
      const magAt2k = singleBinDftMagnitude(steady, 16000, 2000);

      expect(zcFreq).toBeGreaterThan(995);
      expect(zcFreq).toBeLessThan(1005);
      expect(magAt1k).toBeGreaterThan(0.75);
      expect(magAt2k).toBeLessThan(0.01);
    },
  );

  it.each([48000, 44100])(
    "keeps 1 kHz (+-0.5 dB) passband and attenuates 10 kHz >= 60 dB (%i Hz -> 16000 Hz)",
    (inputRate) => {
      const amplitude = 0.5;
      const numSamples = Math.round(inputRate * 2.2);
      const discardSamples = 1600;
      const fftSize = 32768;
      const inputRms = amplitude / Math.SQRT2;

      const out1k = processInBlocks(
        createResampler({ inputRate, outputRate: 16000 }),
        generateSine(1000, inputRate, numSamples, amplitude),
        128,
      ).subarray(discardSamples);

      const out10k = processInBlocks(
        createResampler({ inputRate, outputRate: 16000 }),
        generateSine(10000, inputRate, numSamples, amplitude),
        128,
      ).subarray(discardSamples);

      const gain1kDb = 20 * Math.log10(computeRms(out1k) / inputRms);
      const peak1k = findLargestNonDcPeakHannFft(out1k, 16000, fftSize);
      const peak10k = findLargestNonDcPeakHannFft(out10k, 16000, fftSize);
      const stopbandAttenDb =
        20 * Math.log10(peak1k.peakAmplitude / Math.max(peak10k.peakAmplitude, 1e-12));

      expect(Math.abs(gain1kDb)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(peak1k.peakFreqHz - 1000)).toBeLessThanOrEqual(2);
      expect(stopbandAttenDb).toBeGreaterThanOrEqual(60);
    },
  );

  it.each([48000, 44100])(
    "matches whole-signal output when processed in 128-sample chunks (%i Hz -> 16000 Hz)",
    (inputRate) => {
      const signal = new Float32Array(inputRate);
      for (let i = 0; i < inputRate; i++) {
        signal[i] =
          0.5 * Math.sin((2 * Math.PI * 440 * i) / inputRate) +
          0.3 * Math.cos((2 * Math.PI * 2100 * i) / inputRate);
      }

      const wholeOutput = createResampler({ inputRate, outputRate: 16000 }).process(signal);
      const joined = processInBlocks(
        createResampler({ inputRate, outputRate: 16000 }),
        signal,
        128,
      );

      expect(joined.length).toBe(wholeOutput.length);
      for (let i = 0; i < wholeOutput.length; i++) {
        expect(Math.abs((joined[i] ?? 0) - (wholeOutput[i] ?? 0))).toBeLessThan(1e-6);
      }
    },
  );

  it("supports 16000 -> 16000 passthrough and reset()", () => {
    const resampler = createResampler({ inputRate: 16000, outputRate: 16000 });
    const src = new Float32Array([0.1, -0.2, 0.3]);
    const out = resampler.process(src);
    expect(Array.from(out)).toEqual(Array.from(src));
    out[0] = 0;
    expect(src[0]).toBeCloseTo(0.1, 6);
    resampler.reset();
  });

  it("packs and unpacks PCM16LE bytes via DataView at aligned and odd byteOffsets", () => {
    const src = new Float32Array([-1.5, -1.0, -0.5, 0, 0.5, 1.0, 1.5, Number.NaN]);
    const int16 = float32ToInt16(src);
    expect(Array.from(int16)).toEqual([-32768, -32768, -16384, 0, 16384, 32767, 32767, 0]);

    const leBytes = float32ToPcm16LeBytes(src);
    expect(leBytes.byteLength).toBe(16);
    // -32768 = 0x00 0x80, 32767 = 0xff 0x7f
    expect([leBytes[0], leBytes[1], leBytes[10], leBytes[11]]).toEqual([0x00, 0x80, 0xff, 0x7f]);

    // Odd byteOffset view on larger buffer must decode without throwing
    const slab = new Uint8Array(leBytes.byteLength + 3);
    slab.set(leBytes, 1);
    const oddView = slab.subarray(1, 1 + leBytes.byteLength);
    expect(oddView.byteOffset % 2).toBe(1);

    const decoded = pcm16LeBytesToFloat32(oddView);
    const back = int16ToFloat32(int16);
    expect(Array.from(decoded)).toEqual(Array.from(back));
    expect(() => pcm16LeBytesToFloat32(new Uint8Array(3))).toThrow(RangeError);
  });
});
