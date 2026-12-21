import { DEFAULT_SEGMENTER_CONFIG, type SegmenterConfig } from "@amadeus/server/src/vad/segmenter.js";
import { clientBargeInTriggers, DEFAULT_CLIENT_BARGE_IN_CONFIG, type ClientBargeInConfig } from "./barge-in-rule.js";
import { BACKGROUND_KINDS, EVENT_KINDS, type BackgroundKind, type ClipTruth, type EventKind } from "./manifest.js";
import { scoreBargeIn, scoreEndOfTurn, serverFalseOnsets } from "./score.js";
import { effectiveEndSilenceMs, median, percentileNearestRank } from "./stats.js";

/** The server `endSilenceMs` values of the sweep. */
export const END_SILENCE_GRID_MS: readonly number[] = [256, 320, 384, 448, 550, 640, 768, 896, 1024, 1280, 1536, 2048];
/** The server `offsetThreshold` values of the sweep. The server `onsetThreshold` stays 0.5. */
export const OFFSET_THRESHOLD_GRID: readonly number[] = [0.2, 0.35, 0.5];
/** The client `positiveSpeechThreshold` values of the sweep. The client `negativeSpeechThreshold` stays 0.4. */
export const POSITIVE_THRESHOLD_GRID: readonly number[] = [0.5, 0.65, 0.8];
/** The client `minSpeechMs` values of the sweep. The client `redemptionMs` stays 256. */
export const MIN_SPEECH_GRID_MS: readonly number[] = [96, 160, 256, 384];

/** The percentile of the p90 columns. */
const P90 = 90;

/** One clip with its truth and the Silero probability of each 32 ms window. */
export interface ClipInput {
  readonly id: string;
  readonly background: BackgroundKind;
  readonly durationMs: number;
  readonly truth: ClipTruth;
  readonly probabilities: readonly number[];
}

/** The counts of one clip, for the data table of the report. */
export interface ClipSummary {
  readonly id: string;
  readonly background: BackgroundKind;
  readonly durationMs: number;
  readonly speechLabels: number;
  readonly turns: number;
  readonly pauses: number;
  readonly acks: number;
  readonly events: number;
}

export interface EndOfTurnGrid {
  readonly endSilenceMs: readonly number[];
  readonly offsetThreshold: readonly number[];
}

export interface BargeInGrid {
  readonly positiveSpeechThreshold: readonly number[];
  readonly minSpeechMs: readonly number[];
}

export const DEFAULT_END_OF_TURN_GRID: EndOfTurnGrid = {
  endSilenceMs: END_SILENCE_GRID_MS,
  offsetThreshold: OFFSET_THRESHOLD_GRID,
};

export const DEFAULT_BARGE_IN_GRID: BargeInGrid = {
  positiveSpeechThreshold: POSITIVE_THRESHOLD_GRID,
  minSpeechMs: MIN_SPEECH_GRID_MS,
};

/** The result of one labeled pause at one config. */
export interface PauseOutcome {
  readonly clipId: string;
  readonly turn: number;
  readonly beforeLabel: number;
  readonly afterLabel: number;
  readonly lengthMs: number;
  readonly cut: boolean;
}

/** One server config of the end-of-turn sweep, with the results of all clips. */
export interface EndOfTurnRow {
  readonly offsetThreshold: number;
  readonly endSilenceMs: number;
  readonly effectiveEndSilenceMs: number;
  /** True for the production config (`DEFAULT_SEGMENTER_CONFIG`). */
  readonly isDefault: boolean;
  readonly pausesCut: number;
  readonly pauses: number;
  readonly turnsCut: number;
  readonly turns: number;
  readonly inLabelCutoffs: number;
  readonly waitMedianMs: number | null;
  readonly waitP90Ms: number | null;
  readonly waitN: number;
  /** The wait median minus the wait median of the default row. */
  readonly waitMedianChangeMs: number | null;
  readonly missedEnds: number;
  readonly serverFalseOnsets: number;
  readonly pauseOutcomes: readonly PauseOutcome[];
}

export interface RateCount {
  readonly k: number;
  readonly n: number;
}

export interface BackgroundCount {
  readonly triggers: number;
  readonly backgroundMs: number;
}

/** One client config of the barge-in sweep, with the results of all clips. */
export interface BargeInRow {
  readonly positiveSpeechThreshold: number;
  readonly minSpeechMs: number;
  /** True for the production config (`DEFAULT_CLIENT_BARGE_IN_CONFIG`). */
  readonly isDefault: boolean;
  readonly turnsHit: number;
  readonly turns: number;
  readonly onsetDelayMedianMs: number | null;
  readonly onsetDelayP90Ms: number | null;
  readonly onsetDelayN: number;
  readonly acksTriggered: number;
  readonly acks: number;
  readonly events: Readonly<Record<EventKind, RateCount>>;
  readonly background: Readonly<Record<BackgroundKind, BackgroundCount>>;
}

export function clipSummary(clip: ClipInput): ClipSummary {
  const { truth } = clip;
  return {
    id: clip.id,
    background: clip.background,
    durationMs: clip.durationMs,
    speechLabels: truth.labels.length,
    turns: truth.turns.length,
    pauses: truth.pauses.length,
    acks: truth.acks.length,
    events: truth.events.length,
  };
}

/** The server segmenter config of one sweep row. Only `endSilenceMs` and `offsetThreshold` change. */
export function serverConfigFor(endSilenceMs: number, offsetThreshold: number): SegmenterConfig {
  return { ...DEFAULT_SEGMENTER_CONFIG, endSilenceMs, offsetThreshold };
}

/** The client barge-in config of one sweep row. Only `positiveSpeechThreshold` and `minSpeechMs` change. */
export function clientConfigFor(positiveSpeechThreshold: number, minSpeechMs: number): ClientBargeInConfig {
  return { ...DEFAULT_CLIENT_BARGE_IN_CONFIG, positiveSpeechThreshold, minSpeechMs };
}

function endOfTurnRow(clips: readonly ClipInput[], endSilenceMs: number, offsetThreshold: number): EndOfTurnRow {
  const config = serverConfigFor(endSilenceMs, offsetThreshold);
  const waits: number[] = [];
  const pauseOutcomes: PauseOutcome[] = [];
  let turns = 0;
  let turnsCut = 0;
  let inLabelCutoffs = 0;
  let missedEnds = 0;
  let falseOnsets = 0;

  for (const clip of clips) {
    const score = scoreEndOfTurn(clip.truth, clip.probabilities, config);
    for (const turn of score.turns) {
      turns += 1;
      if (turn.falseCutoffsMs.length > 0) {
        turnsCut += 1;
      }
      if (turn.waitMs !== null) {
        waits.push(turn.waitMs);
      }
    }
    for (const pause of score.pauses) {
      pauseOutcomes.push({
        clipId: clip.id,
        turn: pause.turn,
        beforeLabel: pause.beforeLabel,
        afterLabel: pause.afterLabel,
        lengthMs: pause.lengthMs,
        cut: pause.cut,
      });
    }
    inLabelCutoffs += score.inLabelCutoffs;
    missedEnds += score.missedEnds;
    falseOnsets += serverFalseOnsets(clip.truth, clip.probabilities, config).length;
  }

  return {
    offsetThreshold,
    endSilenceMs,
    effectiveEndSilenceMs: effectiveEndSilenceMs(endSilenceMs),
    isDefault:
      endSilenceMs === DEFAULT_SEGMENTER_CONFIG.endSilenceMs &&
      offsetThreshold === DEFAULT_SEGMENTER_CONFIG.offsetThreshold,
    pausesCut: pauseOutcomes.filter((pause) => pause.cut).length,
    pauses: pauseOutcomes.length,
    turnsCut,
    turns,
    inLabelCutoffs,
    waitMedianMs: median(waits),
    waitP90Ms: percentileNearestRank(waits, P90),
    waitN: waits.length,
    waitMedianChangeMs: null,
    missedEnds,
    serverFalseOnsets: falseOnsets,
    pauseOutcomes,
  };
}

/**
 * Runs the end-of-turn score of all clips for each server config of the grid.
 * The rows are in the sequence of `offsetThreshold`, then `endSilenceMs`.
 */
export function sweepEndOfTurn(
  clips: readonly ClipInput[],
  grid: EndOfTurnGrid = DEFAULT_END_OF_TURN_GRID,
): EndOfTurnRow[] {
  const rows = grid.offsetThreshold.flatMap((offsetThreshold) =>
    grid.endSilenceMs.map((endSilenceMs) => endOfTurnRow(clips, endSilenceMs, offsetThreshold)),
  );
  const baseline = rows.find((row) => row.isDefault)?.waitMedianMs ?? null;
  return rows.map((row) => ({
    ...row,
    waitMedianChangeMs: baseline === null || row.waitMedianMs === null ? null : row.waitMedianMs - baseline,
  }));
}

function bargeInRow(clips: readonly ClipInput[], positiveSpeechThreshold: number, minSpeechMs: number): BargeInRow {
  const config = clientConfigFor(positiveSpeechThreshold, minSpeechMs);
  const delays: number[] = [];
  const events = Object.fromEntries(EVENT_KINDS.map((kind) => [kind, { k: 0, n: 0 }])) as Record<EventKind, RateCount>;
  const background = Object.fromEntries(BACKGROUND_KINDS.map((kind) => [kind, { triggers: 0, backgroundMs: 0 }])) as Record<
    BackgroundKind,
    BackgroundCount
  >;
  let turns = 0;
  let acks = 0;
  let acksTriggered = 0;

  for (const clip of clips) {
    const score = scoreBargeIn(clip.truth, clientBargeInTriggers(clip.probabilities, config), clip.durationMs);
    turns += score.onsetDelaysMs.length;
    for (const delay of score.onsetDelaysMs) {
      if (delay !== null) {
        delays.push(delay);
      }
    }
    acks += score.acksTriggered.length;
    acksTriggered += score.acksTriggered.filter(Boolean).length;
    clip.truth.events.forEach((event, i) => {
      const count = events[event.kind];
      events[event.kind] = { k: count.k + (score.eventsTriggered[i] === true ? 1 : 0), n: count.n + 1 };
    });
    const total = background[clip.background];
    background[clip.background] = {
      triggers: total.triggers + score.backgroundTriggers,
      backgroundMs: total.backgroundMs + score.backgroundMs,
    };
  }

  return {
    positiveSpeechThreshold,
    minSpeechMs,
    isDefault:
      positiveSpeechThreshold === DEFAULT_CLIENT_BARGE_IN_CONFIG.positiveSpeechThreshold &&
      minSpeechMs === DEFAULT_CLIENT_BARGE_IN_CONFIG.minSpeechMs,
    turnsHit: delays.length,
    turns,
    onsetDelayMedianMs: median(delays),
    onsetDelayP90Ms: percentileNearestRank(delays, P90),
    onsetDelayN: delays.length,
    acksTriggered,
    acks,
    events,
    background,
  };
}

/**
 * Runs the client barge-in rule on all clips for each client config of the grid.
 * The rows are in the sequence of `positiveSpeechThreshold`, then `minSpeechMs`.
 */
export function sweepBargeIn(clips: readonly ClipInput[], grid: BargeInGrid = DEFAULT_BARGE_IN_GRID): BargeInRow[] {
  return grid.positiveSpeechThreshold.flatMap((positiveSpeechThreshold) =>
    grid.minSpeechMs.map((minSpeechMs) => bargeInRow(clips, positiveSpeechThreshold, minSpeechMs)),
  );
}
