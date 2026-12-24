/*
 * Audio preparation of the Smart Turn v3 model, as pure functions (no I/O, no timer, no clock).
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
 *
 * reference/features-reference.json holds the output of the numpy code for 3 cases.
 * features.test.ts compares this port with that file.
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
    out[i] = (pcm[i] ?? 0) / 32768;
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
  const filterFreqs = melFreqs.map(melToHertzSlaney);
  const fftFreqs = linspace(0, Math.floor(samplingRate / 2), numFrequencyBins);

  const filterDiff = new Float64Array(filterFreqs.length - 1);
  for (let j = 0; j < filterDiff.length; j += 1) {
    filterDiff[j] = (filterFreqs[j + 1] ?? 0) - (filterFreqs[j] ?? 0);
  }

  const filters = new Float64Array(numMelFilters * numFrequencyBins);
  for (let mel = 0; mel < numMelFilters; mel += 1) {
    // Slaney area normalization.
    const enorm = 2.0 / ((filterFreqs[mel + 2] ?? 0) - (filterFreqs[mel] ?? 0));
    for (let bin = 0; bin < numFrequencyBins; bin += 1) {
      const fft = fftFreqs[bin] ?? 0;
      const down = -((filterFreqs[mel] ?? 0) - fft) / (filterDiff[mel] ?? 1);
      const up = ((filterFreqs[mel + 2] ?? 0) - fft) / (filterDiff[mel + 1] ?? 1);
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

/** The DFT basis of a real input of N_FFT points: index = bin * N_FFT + n. */
const DFT_COS = new Float64Array(N_FREQUENCY_BINS * N_FFT);
const DFT_SIN = new Float64Array(N_FREQUENCY_BINS * N_FFT);
for (let bin = 0; bin < N_FREQUENCY_BINS; bin += 1) {
  for (let n = 0; n < N_FFT; n += 1) {
    const angle = (2 * Math.PI * ((bin * n) % N_FFT)) / N_FFT;
    DFT_COS[bin * N_FFT + n] = Math.cos(angle);
    DFT_SIN[bin * N_FFT + n] = Math.sin(angle);
  }
}

/** np.pad(waveform.astype(np.float64), (pad, pad), mode="reflect"): the edge sample is not repeated. */
function reflectPad(waveform: Float32Array, pad: number): Float64Array {
  const length = waveform.length;
  const out = new Float64Array(length + 2 * pad);
  for (let i = 0; i < length; i += 1) {
    out[pad + i] = waveform[i] ?? 0;
  }
  for (let i = 1; i <= pad; i += 1) {
    out[pad - i] = waveform[i] ?? 0;
    out[pad + length - 1 + i] = waveform[length - 1 - i] ?? 0;
  }
  return out;
}

/**
 * _power_spectrogram: a centered power spectrogram (reflect pad, real DFT, |.|^2) in float64.
 * The result has the index bin * numFrames + frame.
 */
function powerSpectrogram(waveform: Float32Array): { readonly power: Float64Array; readonly numFrames: number } {
  const pad = Math.floor(N_FFT / 2);
  const padded = reflectPad(waveform, pad);
  // sliding_window_view(padded, frame_length)[::hop_length]
  const numFrames = Math.floor((padded.length - N_FFT) / HOP_LENGTH) + 1;
  const power = new Float64Array(N_FREQUENCY_BINS * numFrames);
  const frame = new Float64Array(N_FFT);
  for (let f = 0; f < numFrames; f += 1) {
    const start = f * HOP_LENGTH;
    for (let n = 0; n < N_FFT; n += 1) {
      frame[n] = (padded[start + n] ?? 0) * (HANN_WINDOW[n] ?? 0);
    }
    for (let bin = 0; bin < N_FREQUENCY_BINS; bin += 1) {
      const base = bin * N_FFT;
      let re = 0;
      let im = 0;
      for (let n = 0; n < N_FFT; n += 1) {
        const value = frame[n] ?? 0;
        re += value * (DFT_COS[base + n] ?? 0);
        im -= value * (DFT_SIN[base + n] ?? 0);
      }
      power[bin * numFrames + f] = re * re + im * im;
    }
  }
  return { power, numFrames };
}

/**
 * The zero-mean unit-variance normalization of the waveform, in float32 as in the reference:
 * (x - x.mean()) / np.sqrt(x.var() + 1e-7).
 */
function normalize(x: Float32Array): Float32Array {
  const n = x.length;
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += x[i] ?? 0;
  const mean = Math.fround(sum / n);
  let squares = 0;
  for (let i = 0; i < n; i += 1) {
    const d = Math.fround((x[i] ?? 0) - mean);
    squares += Math.fround(d * d);
  }
  const variance = Math.fround(squares / n);
  const scale = Math.fround(Math.sqrt(Math.fround(variance + NORM_VARIANCE_EPS)));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = Math.fround((x[i] ?? 0) - mean) / scale;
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
  const { power, numFrames } = powerSpectrogram(x);

  // mel_spec = np.maximum(_MEL_FLOOR, _MEL_FILTERS.T @ magnitudes); log_spec = np.log10(mel_spec)
  // log_spec[:, :-1]: the last frame is not kept, so only the first 800 frames are computed.
  const keptFrames = numFrames - 1;
  const logSpec = new Float64Array(SMART_TURN_MEL_BINS * keptFrames);
  let maximum = Number.NEGATIVE_INFINITY;
  for (let mel = 0; mel < SMART_TURN_MEL_BINS; mel += 1) {
    const filterBase = mel * N_FREQUENCY_BINS;
    for (let f = 0; f < keptFrames; f += 1) {
      let energy = 0;
      for (let bin = 0; bin < N_FREQUENCY_BINS; bin += 1) {
        energy += (MEL_FILTERS[filterBase + bin] ?? 0) * (power[bin * numFrames + f] ?? 0);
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
    out[i] = (Math.max(logSpec[i] ?? 0, floor) + 4.0) / 4.0;
  }
  return out;
}
