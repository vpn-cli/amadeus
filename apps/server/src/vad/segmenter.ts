export type SegmenterState = "idle" | "pending" | "speaking";

export type SpeechStartReason = "onset";
export type SpeechEndReason = "silence" | "max_duration" | "flush";

export interface SegmenterConfig {
  readonly sampleRate: number;
  readonly windowSamples: number;
  readonly onsetThreshold: number;
  readonly offsetThreshold: number;
  readonly minSpeechMs: number;
  readonly endSilenceMs: number;
  readonly pendingGapMs: number;
  readonly maxSpeechMs: number;
}

export const DEFAULT_SEGMENTER_CONFIG: SegmenterConfig = {
  sampleRate: 16000,
  windowSamples: 512,
  onsetThreshold: 0.5,
  offsetThreshold: 0.35,
  minSpeechMs: 250,
  endSilenceMs: 550,
  pendingGapMs: 96,
  maxSpeechMs: 30_000,
};

export interface SpeechStartEvent {
  readonly type: "speech_start";
  readonly reason: SpeechStartReason;
  readonly startMs: number;
  readonly confirmedAtMs: number;
  readonly onsetConfirmMs: number;
}

export interface SpeechEndEvent {
  readonly type: "speech_end";
  readonly reason: SpeechEndReason;
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly decidedAtMs: number;
  readonly vadEndMs: number;
}

export type SegmenterEvent = SpeechStartEvent | SpeechEndEvent;

/**
 * Decides the end of a silence in the "speaking" state.
 * The argument is the time in ms from the end of the last voiced window to the end of this window.
 * Return true to end the speech segment at this window.
 */
export type SilenceEndDecider = (silenceMs: number) => boolean;

export interface DetectedSegment {
  readonly index: number;
  readonly startMs: number;
  readonly confirmedAtMs: number;
  readonly endMs: number;
  readonly decidedAtMs: number;
  readonly durationMs: number;
  readonly onsetConfirmMs: number;
  readonly vadEndMs: number;
  readonly endReason: SpeechEndReason;
}

function msToSamples(ms: number, sampleRate: number): number {
  return Math.round((ms * sampleRate) / 1000);
}

function samplesToMs(samples: number, sampleRate: number): number {
  return Math.round((samples * 1000) / sampleRate);
}

/**
 * Pure sample-accurate hysteresis speech segmenter.
 * All internal positions and durations are tracked as integer sample counts.
 */
export class VadHysteresisSegmenter {
  readonly config: SegmenterConfig;

  readonly #minSpeechSamples: number;
  readonly #endSilenceSamples: number;
  readonly #pendingGapLimitSamples: number;
  readonly #maxSpeechSamples: number;

  #currentState: SegmenterState = "idle";
  #totalSamples = 0;
  #pendingOnsetSample = 0;
  #pendingVoicedSamples = 0;
  #pendingGapSamples = 0;
  #lastVoicedSample = 0;

  constructor(config: Partial<SegmenterConfig> = {}) {
    this.config = { ...DEFAULT_SEGMENTER_CONFIG, ...config };
    const {
      sampleRate,
      windowSamples,
      onsetThreshold,
      offsetThreshold,
      minSpeechMs,
      endSilenceMs,
      pendingGapMs,
      maxSpeechMs,
    } = this.config;

    if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
      throw new RangeError(
        `sampleRate must be a positive integer, got ${sampleRate}`,
      );
    }
    if (!Number.isInteger(windowSamples) || windowSamples <= 0) {
      throw new RangeError(
        `windowSamples must be a positive integer, got ${windowSamples}`,
      );
    }
    if (
      offsetThreshold < 0 ||
      onsetThreshold > 1 ||
      offsetThreshold > onsetThreshold
    ) {
      throw new RangeError(
        `Invalid thresholds: offset=${offsetThreshold}, onset=${onsetThreshold}`,
      );
    }
    if (
      minSpeechMs < 0 ||
      endSilenceMs < 0 ||
      pendingGapMs < 0 ||
      maxSpeechMs <= 0
    ) {
      throw new RangeError(
        "Timing configuration values must be non-negative (maxSpeechMs > 0)",
      );
    }

    this.#minSpeechSamples = msToSamples(minSpeechMs, sampleRate);
    this.#endSilenceSamples = msToSamples(endSilenceMs, sampleRate);
    this.#pendingGapLimitSamples = msToSamples(pendingGapMs, sampleRate);
    this.#maxSpeechSamples = msToSamples(maxSpeechMs, sampleRate);
  }

  get state(): SegmenterState {
    return this.#currentState;
  }

  get processedSamples(): number {
    return this.#totalSamples;
  }

  /**
   * The time in ms from the end of the last voiced window to the end of the last window.
   * It is 0 in the states "idle" and "pending".
   */
  get silenceMs(): number {
    if (this.#currentState !== "speaking") {
      return 0;
    }
    return samplesToMs(
      this.#totalSamples - this.#lastVoicedSample,
      this.config.sampleRate,
    );
  }

  reset(): void {
    this.#currentState = "idle";
    this.#totalSamples = 0;
    this.clearPending();
  }

  /**
   * Processes one VAD window.
   * With no endOfSilence, a silence of endSilenceMs or more ends the segment.
   * With endOfSilence, the segmenter calls it at each silent window of the "speaking" state,
   * and the segment ends at that window only if it gives true. The max_duration rule stays.
   */
  push(
    probability: number,
    endOfSilence?: SilenceEndDecider,
  ): SegmenterEvent[] {
    if (!Number.isFinite(probability)) {
      throw new RangeError(
        `probability must be a finite number, got ${probability}`,
      );
    }

    const windowStartSample = this.#totalSamples;
    const windowEndSample = windowStartSample + this.config.windowSamples;
    this.#totalSamples = windowEndSample;

    const events: SegmenterEvent[] = [];

    if (this.#currentState === "idle") {
      if (probability >= this.config.onsetThreshold) {
        this.#currentState = "pending";
        this.#pendingOnsetSample = windowStartSample;
        this.#pendingVoicedSamples = this.config.windowSamples;
        this.#pendingGapSamples = 0;
        this.#lastVoicedSample = windowEndSample;
        this.maybePromotePending(windowEndSample, events);
      }
      return events;
    }

    if (this.#currentState === "pending") {
      if (probability >= this.config.offsetThreshold) {
        this.#pendingGapSamples = 0;
        this.#pendingVoicedSamples += this.config.windowSamples;
        this.#lastVoicedSample = windowEndSample;
        this.maybePromotePending(windowEndSample, events);
      } else {
        this.#pendingGapSamples += this.config.windowSamples;
        if (this.#pendingGapSamples > this.#pendingGapLimitSamples) {
          this.clearPending();
        }
      }
      return events;
    }

    const isVoiced = probability >= this.config.offsetThreshold;
    if (isVoiced) {
      this.#lastVoicedSample = windowEndSample;
    }

    if (!isVoiced && this.isEndOfSilence(windowEndSample, endOfSilence)) {
      events.push(
        this.emitSpeechEnd("silence", this.#lastVoicedSample, windowEndSample),
      );
      return events;
    }

    if (windowEndSample - this.#pendingOnsetSample > this.#maxSpeechSamples) {
      events.push(
        this.emitSpeechEnd(
          "max_duration",
          this.#lastVoicedSample,
          windowEndSample,
        ),
      );
    }

    return events;
  }

  flush(): SegmenterEvent[] {
    if (this.#currentState === "speaking") {
      return [
        this.emitSpeechEnd("flush", this.#lastVoicedSample, this.#totalSamples),
      ];
    }
    if (this.#currentState === "pending") {
      this.clearPending();
    }
    return [];
  }

  private isEndOfSilence(
    windowEndSample: number,
    endOfSilence: SilenceEndDecider | undefined,
  ): boolean {
    const silenceSamples = windowEndSample - this.#lastVoicedSample;
    if (endOfSilence === undefined) {
      return silenceSamples >= this.#endSilenceSamples;
    }
    return endOfSilence(samplesToMs(silenceSamples, this.config.sampleRate));
  }

  private maybePromotePending(
    windowEndSample: number,
    events: SegmenterEvent[],
  ): void {
    if (this.#pendingVoicedSamples < this.#minSpeechSamples) {
      return;
    }

    this.#currentState = "speaking";
    const sr = this.config.sampleRate;
    events.push({
      type: "speech_start",
      reason: "onset",
      startMs: samplesToMs(this.#pendingOnsetSample, sr),
      confirmedAtMs: samplesToMs(windowEndSample, sr),
      onsetConfirmMs: samplesToMs(
        windowEndSample - this.#pendingOnsetSample,
        sr,
      ),
    });

    if (windowEndSample - this.#pendingOnsetSample > this.#maxSpeechSamples) {
      events.push(
        this.emitSpeechEnd(
          "max_duration",
          this.#lastVoicedSample,
          windowEndSample,
        ),
      );
    }
  }

  private emitSpeechEnd(
    reason: SpeechEndReason,
    endSample: number,
    decidedAtSample: number,
  ): SpeechEndEvent {
    const sr = this.config.sampleRate;
    const event: SpeechEndEvent = {
      type: "speech_end",
      reason,
      startMs: samplesToMs(this.#pendingOnsetSample, sr),
      endMs: samplesToMs(endSample, sr),
      durationMs: samplesToMs(endSample - this.#pendingOnsetSample, sr),
      decidedAtMs: samplesToMs(decidedAtSample, sr),
      vadEndMs: samplesToMs(decidedAtSample - endSample, sr),
    };
    this.clearPending();
    return event;
  }

  private clearPending(): void {
    this.#currentState = "idle";
    this.#pendingOnsetSample = 0;
    this.#pendingVoicedSamples = 0;
    this.#pendingGapSamples = 0;
    this.#lastVoicedSample = 0;
  }
}

/**
 * Pairs speech_start and speech_end events into summary segment records.
 */
export function collectSegmentsFromEvents(
  events: readonly SegmenterEvent[],
): DetectedSegment[] {
  const segments: DetectedSegment[] = [];
  let activeStart: SpeechStartEvent | null = null;

  for (const ev of events) {
    if (ev.type === "speech_start") {
      activeStart = ev;
    } else if (ev.type === "speech_end" && activeStart !== null) {
      segments.push({
        index: segments.length + 1,
        startMs: ev.startMs,
        confirmedAtMs: activeStart.confirmedAtMs,
        endMs: ev.endMs,
        decidedAtMs: ev.decidedAtMs,
        durationMs: ev.durationMs,
        onsetConfirmMs: activeStart.onsetConfirmMs,
        vadEndMs: ev.vadEndMs,
        endReason: ev.reason,
      });
      activeStart = null;
    }
  }

  return segments;
}

/**
 * Runs the pure hysteresis segmenter across a synthetic sequence of window probabilities.
 */
export function segmentProbabilities(
  probabilities: readonly number[],
  config: Partial<SegmenterConfig> = {},
): { readonly events: SegmenterEvent[]; readonly segments: DetectedSegment[] } {
  const segmenter = new VadHysteresisSegmenter(config);
  const events: SegmenterEvent[] = [];
  for (const prob of probabilities) {
    events.push(...segmenter.push(prob));
  }
  events.push(...segmenter.flush());
  return {
    events,
    segments: collectSegmentsFromEvents(events),
  };
}
