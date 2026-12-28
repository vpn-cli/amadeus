/**
 * The audio of the echo test at a low sample rate: a decimator and a history of the last samples.
 *
 * The playback worklet gives the audio that it played and the capture worklet gives the mic audio.
 * Both histories end at "now", so the echo test needs no time stamps.
 * This module has no I/O, no clock and no timer.
 */

/** The sample rate of the echo test. */
export const ECHO_SAMPLE_RATE = 4000;

/** Gives the mean of each `factor` samples. It keeps an incomplete group for the next call. */
export class BoxDecimator {
  readonly #factor: number;
  #sum = 0;
  #count = 0;

  constructor(factor: number) {
    if (!Number.isInteger(factor) || factor < 1) {
      throw new RangeError("factor must be an integer of 1 or more");
    }
    this.#factor = factor;
  }

  process(input: ArrayLike<number>): number[] {
    const out: number[] = [];
    for (let i = 0; i < input.length; i += 1) {
      this.#sum += input[i] ?? 0;
      this.#count += 1;
      if (this.#count === this.#factor) {
        out.push(this.#sum / this.#factor);
        this.#sum = 0;
        this.#count = 0;
      }
    }
    return out;
  }
}

/** The last `capacity` samples of a signal. The samples before the first push are 0. */
export class SampleHistory {
  readonly #ring: Float32Array;
  #writeIdx = 0;

  constructor(capacity: number) {
    this.#ring = new Float32Array(capacity);
  }

  push(samples: ArrayLike<number>): void {
    for (let i = 0; i < samples.length; i += 1) {
      this.#ring[this.#writeIdx] = samples[i] ?? 0;
      this.#writeIdx = (this.#writeIdx + 1) % this.#ring.length;
    }
  }

  /** A copy of the last `count` samples, the oldest sample first. */
  tail(count: number): Float32Array {
    const capacity = this.#ring.length;
    if (count > capacity) {
      throw new RangeError("count is more than the capacity of the history");
    }
    const out = new Float32Array(count);
    const start = (this.#writeIdx - count + capacity) % capacity;
    const first = Math.min(count, capacity - start);
    out.set(this.#ring.subarray(start, start + first), 0);
    out.set(this.#ring.subarray(0, count - first), first);
    return out;
  }
}
