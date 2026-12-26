export const PLAYBACK_SAMPLE_RATE = 24000;
export const RING_CAPACITY_SAMPLES = 48000; // 2,000 ms at 24 kHz
export const PREBUFFER_SAMPLES = 1440; // 60 ms (3 x 20 ms frames)

export interface StreamGateCounters {
  readonly activeTurnId: number | null;
  readonly nextSeq: number;
  readonly framesAccepted: number;
  readonly duplicates: number;
  readonly seqGaps: number;
  readonly staleTurnDrops: number;
  readonly flushes: number;
}

export type AudioStartOutcome =
  | { readonly action: "flush"; readonly turnId: number }
  | { readonly action: "keep"; readonly turnId: number }
  | { readonly action: "drop_stale"; readonly turnId: number };

export type AudioFrameOutcome =
  | {
      readonly action: "play";
      readonly turnId: number;
      readonly flushed: boolean;
      readonly gap: number;
      readonly samples: Float32Array;
    }
  | {
      readonly action: "drop_duplicate";
      readonly turnId: number;
      readonly flushed: boolean;
    }
  | {
      readonly action: "drop_stale";
      readonly turnId: number;
    };

/**
 * Main-thread playback stream gate for ordered WebSocket agent_audio frames.
 *
 * Does not reorder frames: duplicate seq (< nextSeq) is dropped, and forward
 * gaps (seq > nextSeq) count the gap, advance nextSeq = seq + 1, and play
 * immediately. Flushes whenever a new non-stale turn_id appears in audio_start
 * or in a binary frame header, whichever arrives first.
 */
export class PlaybackStreamGate {
  #activeTurnId: number | null = null;
  #nextSeq = 0;
  #framesAccepted = 0;
  #duplicates = 0;
  #seqGaps = 0;
  #staleTurnDrops = 0;
  #flushes = 0;
  readonly #interruptedTurns = new Set<number>();

  #isStaleTurn(turnId: number): boolean {
    if (this.#interruptedTurns.has(turnId)) {
      return true;
    }
    return this.#activeTurnId !== null && turnId < this.#activeTurnId;
  }

  markInterrupted(turnId: number): void {
    this.#interruptedTurns.add(turnId);
    if (this.#activeTurnId === turnId) {
      this.#activeTurnId = null;
      this.#nextSeq = 0;
      this.#flushes += 1;
    }
  }

  onAudioStart(turnId: number, startSeq = 0): AudioStartOutcome {
    if (this.#isStaleTurn(turnId)) {
      this.#staleTurnDrops += 1;
      return { action: "drop_stale", turnId };
    }
    if (this.#activeTurnId !== turnId) {
      this.#activeTurnId = turnId;
      this.#nextSeq = startSeq;
      this.#flushes += 1;
      return { action: "flush", turnId };
    }
    return { action: "keep", turnId };
  }

  onAudioFrame(
    turnId: number,
    seq: number,
    samples: Float32Array,
  ): AudioFrameOutcome {
    if (this.#isStaleTurn(turnId)) {
      this.#staleTurnDrops += 1;
      return { action: "drop_stale", turnId };
    }

    let flushed = false;
    if (this.#activeTurnId !== turnId) {
      this.#activeTurnId = turnId;
      this.#nextSeq = 0;
      this.#flushes += 1;
      flushed = true;
    }

    if (seq < this.#nextSeq) {
      this.#duplicates += 1;
      return { action: "drop_duplicate", turnId, flushed };
    }

    const gap = seq > this.#nextSeq ? seq - this.#nextSeq : 0;
    if (gap > 0) {
      this.#seqGaps += gap;
    }
    this.#nextSeq = seq + 1;
    this.#framesAccepted += 1;

    return {
      action: "play",
      turnId,
      flushed,
      gap,
      samples,
    };
  }

  reset(): void {
    this.#activeTurnId = null;
    this.#nextSeq = 0;
    this.#framesAccepted = 0;
    this.#duplicates = 0;
    this.#seqGaps = 0;
    this.#staleTurnDrops = 0;
    this.#flushes = 0;
    this.#interruptedTurns.clear();
  }

  getCounters(): StreamGateCounters {
    return {
      activeTurnId: this.#activeTurnId,
      nextSeq: this.#nextSeq,
      framesAccepted: this.#framesAccepted,
      duplicates: this.#duplicates,
      seqGaps: this.#seqGaps,
      staleTurnDrops: this.#staleTurnDrops,
      flushes: this.#flushes,
    };
  }
}

export interface RingRenderStats {
  readonly turnId: number | null;
  readonly bufferedSamples: number;
  readonly playedSamples: number;
  readonly underruns: number;
  readonly overflows: number;
}

/**
 * Fixed-capacity circular Float32 ring buffer with 60 ms pre-buffer priming,
 * oldest-sample drop on overflow, per-turn played-sample tracking, and fast turn flush.
 *
 * Pause (two-stage barge-in): pauseTurn() stops the playback of the active turn and
 * keeps the audio that was not played. In the pause, renderQuantum() gives silence and
 * counts no played samples and no underruns. A push in the pause is kept up to the ring
 * capacity; a push that does not fit is refused (push returns false) and nothing changes.
 * resumeTurn() continues at the first sample that was not played.
 */
export class PlaybackRingBuffer {
  readonly #ring: Float32Array;
  readonly #capacity: number;
  readonly #prebufferSamples: number;
  #readIdx = 0;
  #writeIdx = 0;
  #bufferedSamples = 0;
  #primed = false;
  #activeTurnId: number | null = null;
  #drainedTurnId: number | null = null;
  #paused = false;
  readonly #playedSamplesByTurn = new Map<number, number>();
  #underruns = 0;
  #overflows = 0;

  constructor(
    capacitySamples = RING_CAPACITY_SAMPLES,
    prebufferSamples = PREBUFFER_SAMPLES,
  ) {
    this.#capacity = capacitySamples;
    this.#prebufferSamples = prebufferSamples;
    this.#ring = new Float32Array(capacitySamples);
  }

  clearRing(): void {
    this.#readIdx = 0;
    this.#writeIdx = 0;
    this.#bufferedSamples = 0;
    this.#primed = false;
    this.#drainedTurnId = null;
    this.#paused = false;
  }

  flushTurn(turnId: number | null): void {
    this.clearRing();
    this.#activeTurnId = turnId;
    if (turnId !== null && !this.#playedSamplesByTurn.has(turnId)) {
      this.#playedSamplesByTurn.set(turnId, 0);
    }
  }

  interruptTurn(turnId: number): number {
    const playedSamples = this.getPlayedSamples(turnId);
    if (this.#activeTurnId === null || this.#activeTurnId === turnId) {
      this.flushTurn(null);
    }
    return playedSamples;
  }

  /**
   * Pauses the playback of the active turn. Returns true when turnId is the active
   * turn (also when the ring is already paused). Otherwise it changes nothing.
   */
  pauseTurn(turnId: number): boolean {
    if (this.#activeTurnId === null || this.#activeTurnId !== turnId) {
      return false;
    }
    this.#paused = true;
    return true;
  }

  /** Stops the pause of turnId. Returns false when the ring is not paused for turnId. */
  resumeTurn(turnId: number): boolean {
    if (!this.#paused || this.#activeTurnId !== turnId) {
      return false;
    }
    this.#paused = false;
    return true;
  }

  isPaused(): boolean {
    return this.#paused;
  }

  drainTurn(turnId: number): void {
    if (this.#activeTurnId === turnId) {
      this.#drainedTurnId = turnId;
    }
  }

  isDrainedTurn(turnId: number | null): boolean {
    return turnId !== null && this.#drainedTurnId === turnId;
  }

  /**
   * Stores samples for turnId. A different turn flushes the ring first (this also
   * stops a pause). Returns false only in a pause, when the samples do not fit in
   * the free capacity: then no sample is stored and no state changes.
   */
  push(turnId: number, samples: Float32Array): boolean {
    if (turnId !== this.#activeTurnId) {
      this.flushTurn(turnId);
    }
    const incoming = samples.length;
    if (incoming === 0) {
      return true;
    }

    if (this.#paused && this.#bufferedSamples + incoming > this.#capacity) {
      return false;
    }

    // In a pause the samples fit here, so the oldest-sample drop below never runs.
    if (!this.#paused && incoming >= this.#capacity) {
      this.#overflows += 1;
      this.clearRing();
      const tail = samples.subarray(incoming - this.#capacity);
      this.#ring.set(tail, 0);
      this.#writeIdx = 0;
      this.#bufferedSamples = this.#capacity;
      return true;
    }

    if (this.#bufferedSamples + incoming > this.#capacity) {
      const dropCount = this.#bufferedSamples + incoming - this.#capacity;
      this.#readIdx = (this.#readIdx + dropCount) % this.#capacity;
      this.#bufferedSamples -= dropCount;
      this.#overflows += 1;
    }

    const firstPart = Math.min(incoming, this.#capacity - this.#writeIdx);
    this.#ring.set(samples.subarray(0, firstPart), this.#writeIdx);
    if (firstPart < incoming) {
      this.#ring.set(samples.subarray(firstPart), 0);
    }
    this.#writeIdx = (this.#writeIdx + incoming) % this.#capacity;
    this.#bufferedSamples += incoming;
    return true;
  }

  renderQuantum(dest: Float32Array): number {
    if (this.#paused) {
      // Silence. No played samples, no underrun and no change of the prebuffer state.
      dest.fill(0);
      return 0;
    }
    const quantumLength = dest.length;
    if (
      !this.#primed &&
      (this.#bufferedSamples >= this.#prebufferSamples ||
        (this.#drainedTurnId !== null &&
          this.#drainedTurnId === this.#activeTurnId &&
          this.#bufferedSamples > 0))
    ) {
      this.#primed = true;
    }

    let consumed = 0;
    if (!this.#primed) {
      dest.fill(0);
    } else if (this.#bufferedSamples >= quantumLength) {
      for (let i = 0; i < quantumLength; i++) {
        dest[i] = this.#ring[this.#readIdx] ?? 0;
        this.#readIdx = (this.#readIdx + 1) % this.#capacity;
      }
      this.#bufferedSamples -= quantumLength;
      consumed = quantumLength;
    } else {
      for (let i = 0; i < this.#bufferedSamples; i++) {
        dest[i] = this.#ring[this.#readIdx] ?? 0;
        this.#readIdx = (this.#readIdx + 1) % this.#capacity;
      }
      dest.fill(0, this.#bufferedSamples);
      consumed = this.#bufferedSamples;
      this.#bufferedSamples = 0;
      this.#primed = false;
      if (this.#drainedTurnId !== this.#activeTurnId) {
        this.#underruns += 1;
      }
    }

    if (consumed > 0 && this.#activeTurnId !== null) {
      const prev = this.#playedSamplesByTurn.get(this.#activeTurnId) ?? 0;
      this.#playedSamplesByTurn.set(this.#activeTurnId, prev + consumed);
    }

    return consumed;
  }

  getPlayedSamples(turnId: number): number {
    return this.#playedSamplesByTurn.get(turnId) ?? 0;
  }

  getStats(): RingRenderStats {
    const playedSamples =
      this.#activeTurnId === null
        ? 0
        : (this.#playedSamplesByTurn.get(this.#activeTurnId) ?? 0);
    return {
      turnId: this.#activeTurnId,
      bufferedSamples: this.#bufferedSamples,
      playedSamples,
      underruns: this.#underruns,
      overflows: this.#overflows,
    };
  }
}
