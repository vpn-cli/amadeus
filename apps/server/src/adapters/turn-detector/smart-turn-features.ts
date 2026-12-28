/*
 * Audio preparation of the Smart Turn v3 model, as pure functions (no I/O, no timer, no clock).
 *
 * This file is a port of spikes/smart-turn/features.ts (PR #50). The float operations stay in the same
 * sequence, with 2 changes for speed (the spike code took about 1.7 s for each call under v8 coverage):
 * - the DFT of each frame is a mixed-radix FFT, not a direct sum of 400 terms for each bin;
 * - the mel sum adds only the filter weights that are not 0 (equal bit for bit).
 * The values agree with spikes/smart-turn/reference/features-reference.json within 1e-4
 * (smart-turn-features.test.ts).
 *
 * The file has no import statement and uses only erasable TypeScript syntax. Thus the worker thread
 * of the adapter can load it with the native type stripping of Node.js and no loader.
 *
 * Port of compute_whisper_log_mel_features of the Pipecat file
 * src/pipecat/audio/turn/smart_turn/_whisper_features.py at commit
 * a27f2ce499466d01602f8a41ee50e0db3270e1fc
 * (https://github.com/pipecat-ai/pipecat). The header of that file says:
 *   Copyright (c) 2024-2026, Daily
 *   SPDX-License-Identifier: BSD 2-Clause License
 *   Portions derived from Hugging Face Transformers
 *   (src/transformers/models/whisper/feature_extraction_whisper.py and
 *   src/transformers/audio_utils.py), Copyright 2022 The HuggingFace Inc. team,
 *   Copyright 2023 The HuggingFace Inc. team and the librosa & torchaudio authors,
 *   licensed under the Apache License, Version 2.0. Modified by Daily.
 *
 * fitToEightSeconds is a port of truncate_audio_to_last_n_seconds of audio_utils.py of
 * https://github.com/pipecat-ai/smart-turn at commit 4e12f2bbef04e47c348836f57100885f6973a5ae
 * (BSD 2-Clause).
 */

export const SMART_TURN_SAMPLE_RATE = 16000;
/** 8 s at 16 kHz. */
export const SMART_TURN_MAX_SAMPLES = 128000;
export const SMART_TURN_MEL_BINS = 80;
export const SMART_TURN_FRAMES = 800;

const N_FFT = 400;
const HOP_LENGTH = 160;
const N_FREQUENCY_BINS = N_FFT / 2 + 1; // 201
const MEL_FLOOR = 1e-10;
const NORM_VARIANCE_EPS = 1e-7;

/** Changes int16 samples to float32 values: sample / 32768. */
export function pcm16ToFloat32(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) {
    out[i] = pcm[i]! / 32768;
  }
  return out;
}

/**
 * Gives 128000 samples: the last 128000 samples of a longer input, or the input after zeros
 * at the start of a shorter input (truncate_audio_to_last_n_seconds, n_seconds=8).
 */
export function fitToEightSeconds(samples: Float32Array): Float32Array {
  if (samples.length >= SMART_TURN_MAX_SAMPLES) {
    return samples.slice(samples.length - SMART_TURN_MAX_SAMPLES);
  }
  const out = new Float32Array(SMART_TURN_MAX_SAMPLES);
  out.set(samples, SMART_TURN_MAX_SAMPLES - samples.length);
  return out;
}

/** _hertz_to_mel_slaney */
function hertzToMelSlaney(freq: number): number {
  const minLogHertz = 1000.0;
  const minLogMel = 15.0;
  const logstep = 27.0 / Math.log(6.4);
  if (freq >= minLogHertz) {
    return minLogMel + Math.log(freq / minLogHertz) * logstep;
  }
  return (3.0 * freq) / 200.0;
}

/** _mel_to_hertz_slaney */
function melToHertzSlaney(mels: number): number {
  const minLogHertz = 1000.0;
  const minLogMel = 15.0;
  const logstep = Math.log(6.4) / 27.0;
  if (mels >= minLogMel) {
    return minLogHertz * Math.exp(logstep * (mels - minLogMel));
  }
  return (200.0 * mels) / 3.0;
}

/** np.linspace(start, stop, num) with the endpoint. */
function linspace(start: number, stop: number, num: number): Float64Array {
  const out = new Float64Array(num);
  const step = (stop - start) / (num - 1);
  for (let i = 0; i < num; i += 1) {
    out[i] = i * step + start;
  }
  out[num - 1] = stop;
  return out;
}

/**
 * _build_mel_filterbank: a Slaney-normalized triangular mel filterbank.
 * The result is the transpose of the numpy matrix: index = mel * numFrequencyBins + bin.
 */
function buildMelFilterbank(
  numFrequencyBins: number,
  numMelFilters: number,
  minFrequency: number,
  maxFrequency: number,
  samplingRate: number,
): Float64Array {
  const melMin = hertzToMelSlaney(minFrequency);
  const melMax = hertzToMelSlaney(maxFrequency);
  const melFreqs = linspace(melMin, melMax, numMelFilters + 2);
  const filterFreqs = melFreqs.map((mels) => melToHertzSlaney(mels));
  const fftFreqs = linspace(0, Math.floor(samplingRate / 2), numFrequencyBins);

  const filterDiff = new Float64Array(filterFreqs.length - 1);
  for (let j = 0; j < filterDiff.length; j += 1) {
    filterDiff[j] = filterFreqs[j + 1]! - filterFreqs[j]!;
  }

  const filters = new Float64Array(numMelFilters * numFrequencyBins);
  for (let mel = 0; mel < numMelFilters; mel += 1) {
    // Slaney area normalization.
    const enorm = 2.0 / (filterFreqs[mel + 2]! - filterFreqs[mel]!);
    for (let bin = 0; bin < numFrequencyBins; bin += 1) {
      const fft = fftFreqs[bin]!;
      const down = -(filterFreqs[mel]! - fft) / filterDiff[mel]!;
      const up = (filterFreqs[mel + 2]! - fft) / filterDiff[mel + 1]!;
      filters[mel * numFrequencyBins + bin] = Math.max(0, Math.min(down, up)) * enorm;
    }
  }
  return filters;
}

/** _periodic_hann_window: np.hanning(window_length + 1)[:-1]. */
function periodicHannWindow(windowLength: number): Float64Array {
  const m = windowLength + 1;
  const out = new Float64Array(windowLength);
  for (let i = 0; i < windowLength; i += 1) {
    // np.hanning(M) = 0.5 + 0.5 * cos(pi * n / (M - 1)) for n = 1 - M, 3 - M, ..., M - 1.
    const n = 1 - m + 2 * i;
    out[i] = 0.5 + 0.5 * Math.cos((Math.PI * n) / (m - 1));
  }
  return out;
}

const HANN_WINDOW = periodicHannWindow(N_FFT);
const MEL_FILTERS = buildMelFilterbank(N_FREQUENCY_BINS, SMART_TURN_MEL_BINS, 0.0, SMART_TURN_SAMPLE_RATE / 2.0, SMART_TURN_SAMPLE_RATE);

/**
 * The weights of MEL_FILTERS that are not 0, in the order of the bins: mel m has the entries
 * MEL_START[m] to MEL_START[m + 1] - 1 of MEL_BIN and MEL_WEIGHT.
 * A weight of 0 adds +0 to the sum of a finite power, so the sum over these entries is equal bit for bit
 * to the sum over all 201 bins.
 */
const MEL_START = new Int32Array(SMART_TURN_MEL_BINS + 1);
const MEL_BIN_LIST: number[] = [];
const MEL_WEIGHT_LIST: number[] = [];
for (let mel = 0; mel < SMART_TURN_MEL_BINS; mel += 1) {
  MEL_START[mel] = MEL_BIN_LIST.length;
  for (let bin = 0; bin < N_FREQUENCY_BINS; bin += 1) {
    const weight = MEL_FILTERS[mel * N_FREQUENCY_BINS + bin]!;
    if (weight !== 0) {
      MEL_BIN_LIST.push(bin);
      MEL_WEIGHT_LIST.push(weight);
    }
  }
}
MEL_START[SMART_TURN_MEL_BINS] = MEL_BIN_LIST.length;
const MEL_BIN = Int32Array.from(MEL_BIN_LIST);
const MEL_WEIGHT = Float64Array.from(MEL_WEIGHT_LIST);

/**
 * The DFT of a frame of 400 points is a mixed-radix FFT (400 = 4 * 4 * 5 * 5, decimation in time).
 * The spike and numpy compute the same DFT. Only the rounding of the float64 sums is different, far below 1e-4.
 */
const FFT_FACTORS = [4, 4, 5, 5];
/** W_400^j = exp(-2 pi i j / 400) for j = 0 to 399. */
const TWIDDLE_RE = new Float64Array(N_FFT);
const TWIDDLE_IM = new Float64Array(N_FFT);
for (let j = 0; j < N_FFT; j += 1) {
  const angle = (2 * Math.PI * j) / N_FFT;
  TWIDDLE_RE[j] = Math.cos(angle);
  TWIDDLE_IM[j] = -Math.sin(angle);
}
/** The constants of the radix-5 butterfly: W_5^1 = C1 - i S1 and W_5^2 = C2 - i S2. */
const C1 = Math.cos((2 * Math.PI) / 5);
const C2 = Math.cos((4 * Math.PI) / 5);
const S1 = Math.sin((2 * Math.PI) / 5);
const S2 = Math.sin((4 * Math.PI) / 5);
/** The output of the FFT of one frame: the real and the imaginary parts. */
const SPECTRUM_RE = new Float64Array(N_FFT);
const SPECTRUM_IM = new Float64Array(N_FFT);

/**
 * Puts the DFT of the n real points input[inOffset + j * inStride] (j = 0 to n - 1) into
 * SPECTRUM_RE and SPECTRUM_IM at outOffset to outOffset + n - 1.
 */
function fft(input: Float64Array, inOffset: number, inStride: number, outOffset: number, n: number, factorIndex: number): void {
  const p = FFT_FACTORS[factorIndex]!;
  const m = n / p;
  if (m === 1) {
    for (let r = 0; r < p; r += 1) {
      SPECTRUM_RE[outOffset + r] = input[inOffset + r * inStride]!;
      SPECTRUM_IM[outOffset + r] = 0;
    }
  } else {
    for (let r = 0; r < p; r += 1) {
      fft(input, inOffset + r * inStride, inStride * p, outOffset + r * m, m, factorIndex + 1);
    }
  }
  // X[k + q * m] = sum over r of (W_n^(r * k) * Y_r[k]) * W_p^(r * q), with W_n^j = W_400^(j * 400 / n).
  if (p === 4) {
    butterfly4(outOffset, m, N_FFT / n);
  } else {
    butterfly5(outOffset, m, N_FFT / n);
  }
}

/** The radix-4 butterflies of one FFT node: W_4 = -i. */
function butterfly4(outOffset: number, m: number, step: number): void {
  for (let k = 0; k < m; k += 1) {
    const i0 = outOffset + k;
    const i1 = i0 + m;
    const i2 = i1 + m;
    const i3 = i2 + m;
    const t1 = k * step;
    const t2 = 2 * t1;
    const t3 = 3 * t1;
    const a0r = SPECTRUM_RE[i0]!;
    const a0i = SPECTRUM_IM[i0]!;
    const y1r = SPECTRUM_RE[i1]!;
    const y1i = SPECTRUM_IM[i1]!;
    const a1r = y1r * TWIDDLE_RE[t1]! - y1i * TWIDDLE_IM[t1]!;
    const a1i = y1r * TWIDDLE_IM[t1]! + y1i * TWIDDLE_RE[t1]!;
    const y2r = SPECTRUM_RE[i2]!;
    const y2i = SPECTRUM_IM[i2]!;
    const a2r = y2r * TWIDDLE_RE[t2]! - y2i * TWIDDLE_IM[t2]!;
    const a2i = y2r * TWIDDLE_IM[t2]! + y2i * TWIDDLE_RE[t2]!;
    const y3r = SPECTRUM_RE[i3]!;
    const y3i = SPECTRUM_IM[i3]!;
    const a3r = y3r * TWIDDLE_RE[t3]! - y3i * TWIDDLE_IM[t3]!;
    const a3i = y3r * TWIDDLE_IM[t3]! + y3i * TWIDDLE_RE[t3]!;
    const s02r = a0r + a2r;
    const s02i = a0i + a2i;
    const d02r = a0r - a2r;
    const d02i = a0i - a2i;
    const s13r = a1r + a3r;
    const s13i = a1i + a3i;
    const d13r = a1r - a3r;
    const d13i = a1i - a3i;
    // X0 = a0 + a1 + a2 + a3, X2 = a0 - a1 + a2 - a3, X1 = (a0 - a2) - i (a1 - a3), X3 = (a0 - a2) + i (a1 - a3).
    SPECTRUM_RE[i0] = s02r + s13r;
    SPECTRUM_IM[i0] = s02i + s13i;
    SPECTRUM_RE[i2] = s02r - s13r;
    SPECTRUM_IM[i2] = s02i - s13i;
    SPECTRUM_RE[i1] = d02r + d13i;
    SPECTRUM_IM[i1] = d02i - d13r;
    SPECTRUM_RE[i3] = d02r - d13i;
    SPECTRUM_IM[i3] = d02i + d13r;
  }
}

/** The radix-5 butterflies of one FFT node. */
function butterfly5(outOffset: number, m: number, step: number): void {
  for (let k = 0; k < m; k += 1) {
    const i0 = outOffset + k;
    const i1 = i0 + m;
    const i2 = i1 + m;
    const i3 = i2 + m;
    const i4 = i3 + m;
    const t1 = k * step;
    const t2 = 2 * t1;
    const t3 = 3 * t1;
    const t4 = 4 * t1;
    const a0r = SPECTRUM_RE[i0]!;
    const a0i = SPECTRUM_IM[i0]!;
    const y1r = SPECTRUM_RE[i1]!;
    const y1i = SPECTRUM_IM[i1]!;
    const a1r = y1r * TWIDDLE_RE[t1]! - y1i * TWIDDLE_IM[t1]!;
    const a1i = y1r * TWIDDLE_IM[t1]! + y1i * TWIDDLE_RE[t1]!;
    const y2r = SPECTRUM_RE[i2]!;
    const y2i = SPECTRUM_IM[i2]!;
    const a2r = y2r * TWIDDLE_RE[t2]! - y2i * TWIDDLE_IM[t2]!;
    const a2i = y2r * TWIDDLE_IM[t2]! + y2i * TWIDDLE_RE[t2]!;
    const y3r = SPECTRUM_RE[i3]!;
    const y3i = SPECTRUM_IM[i3]!;
    const a3r = y3r * TWIDDLE_RE[t3]! - y3i * TWIDDLE_IM[t3]!;
    const a3i = y3r * TWIDDLE_IM[t3]! + y3i * TWIDDLE_RE[t3]!;
    const y4r = SPECTRUM_RE[i4]!;
    const y4i = SPECTRUM_IM[i4]!;
    const a4r = y4r * TWIDDLE_RE[t4]! - y4i * TWIDDLE_IM[t4]!;
    const a4i = y4r * TWIDDLE_IM[t4]! + y4i * TWIDDLE_RE[t4]!;
    const s14r = a1r + a4r;
    const s14i = a1i + a4i;
    const s23r = a2r + a3r;
    const s23i = a2i + a3i;
    const d14r = a1r - a4r;
    const d14i = a1i - a4i;
    const d23r = a2r - a3r;
    const d23i = a2i - a3i;
    // X1 and X4 = b1 -/+ i u1, X2 and X3 = b2 -/+ i u2.
    const b1r = a0r + C1 * s14r + C2 * s23r;
    const b1i = a0i + C1 * s14i + C2 * s23i;
    const b2r = a0r + C2 * s14r + C1 * s23r;
    const b2i = a0i + C2 * s14i + C1 * s23i;
    const u1r = S1 * d14r + S2 * d23r;
    const u1i = S1 * d14i + S2 * d23i;
    const u2r = S2 * d14r - S1 * d23r;
    const u2i = S2 * d14i - S1 * d23i;
    SPECTRUM_RE[i0] = a0r + s14r + s23r;
    SPECTRUM_IM[i0] = a0i + s14i + s23i;
    SPECTRUM_RE[i1] = b1r + u1i;
    SPECTRUM_IM[i1] = b1i - u1r;
    SPECTRUM_RE[i4] = b1r - u1i;
    SPECTRUM_IM[i4] = b1i + u1r;
    SPECTRUM_RE[i2] = b2r + u2i;
    SPECTRUM_IM[i2] = b2i - u2r;
    SPECTRUM_RE[i3] = b2r - u2i;
    SPECTRUM_IM[i3] = b2i + u2r;
  }
}

/** np.pad(waveform.astype(np.float64), (pad, pad), mode="reflect"): the edge sample is not repeated. */
function reflectPad(waveform: Float32Array, pad: number): Float64Array {
  const length = waveform.length;
  const out = new Float64Array(length + 2 * pad);
  for (let i = 0; i < length; i += 1) {
    out[pad + i] = waveform[i]!;
  }
  for (let i = 1; i <= pad; i += 1) {
    out[pad - i] = waveform[i]!;
    out[pad + length - 1 + i] = waveform[length - 1 - i]!;
  }
  return out;
}

/**
 * _power_spectrogram: a centered power spectrogram (reflect pad, real DFT, |.|^2) in float64.
 * log_spec[:, :-1] does not keep the last frame, so the result has only the first numFrames - 1 frames.
 * The result has the index frame * 201 + bin.
 */
function powerSpectrogram(waveform: Float32Array): { readonly power: Float64Array; readonly keptFrames: number } {
  const pad = Math.floor(N_FFT / 2);
  const padded = reflectPad(waveform, pad);
  // sliding_window_view(padded, frame_length)[::hop_length]
  const numFrames = Math.floor((padded.length - N_FFT) / HOP_LENGTH) + 1;
  const keptFrames = numFrames - 1;
  const power = new Float64Array(N_FREQUENCY_BINS * keptFrames);
  const frame = new Float64Array(N_FFT);
  for (let f = 0; f < keptFrames; f += 1) {
    const start = f * HOP_LENGTH;
    for (let n = 0; n < N_FFT; n += 1) {
      frame[n] = padded[start + n]! * HANN_WINDOW[n]!;
    }
    fft(frame, 0, 1, 0, N_FFT, 0);
    const base = f * N_FREQUENCY_BINS;
    for (let bin = 0; bin < N_FREQUENCY_BINS; bin += 1) {
      const re = SPECTRUM_RE[bin]!;
      const im = SPECTRUM_IM[bin]!;
      power[base + bin] = re * re + im * im;
    }
  }
  return { power, keptFrames };
}

/**
 * The zero-mean unit-variance normalization of the waveform, in float32 as in the reference:
 * (x - x.mean()) / np.sqrt(x.var() + 1e-7).
 */
function normalize(x: Float32Array): Float32Array {
  const n = x.length;
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += x[i]!;
  const mean = Math.fround(sum / n);
  let squares = 0;
  for (let i = 0; i < n; i += 1) {
    const d = Math.fround(x[i]! - mean);
    squares += Math.fround(d * d);
  }
  const variance = Math.fround(squares / n);
  const scale = Math.fround(Math.sqrt(Math.fround(variance + NORM_VARIANCE_EPS)));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = Math.fround(x[i]! - mean) / scale;
  }
  return out;
}

/**
 * The log-mel features of the model input: fitToEightSeconds, then
 * compute_whisper_log_mel_features(audio, do_normalize=True).
 * Gives 80 * 800 float32 values with index = mel * 800 + frame.
 */
export function smartTurnFeatures(samples: Float32Array): Float32Array {
  const x = normalize(fitToEightSeconds(samples));
  const { power, keptFrames } = powerSpectrogram(x);

  // mel_spec = np.maximum(_MEL_FLOOR, _MEL_FILTERS.T @ magnitudes); log_spec = np.log10(mel_spec)
  // log_spec[:, :-1]: the last frame is not kept, so only the first 800 frames are computed.
  const logSpec = new Float64Array(SMART_TURN_MEL_BINS * keptFrames);
  let maximum = Number.NEGATIVE_INFINITY;
  for (let mel = 0; mel < SMART_TURN_MEL_BINS; mel += 1) {
    const first = MEL_START[mel]!;
    const last = MEL_START[mel + 1]!;
    for (let f = 0; f < keptFrames; f += 1) {
      const base = f * N_FREQUENCY_BINS;
      let energy = 0;
      for (let entry = first; entry < last; entry += 1) {
        energy += MEL_WEIGHT[entry]! * power[base + MEL_BIN[entry]!]!;
      }
      const value = Math.log10(Math.max(MEL_FLOOR, energy));
      logSpec[mel * keptFrames + f] = value;
      if (value > maximum) maximum = value;
    }
  }

  // np.maximum(log_spec, log_spec.max() - 8.0); (log_spec + 4.0) / 4.0; astype(np.float32)
  const floor = maximum - 8.0;
  const out = new Float32Array(SMART_TURN_MEL_BINS * SMART_TURN_FRAMES);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = (Math.max(logSpec[i]!, floor) + 4.0) / 4.0;
  }
  return out;
}
