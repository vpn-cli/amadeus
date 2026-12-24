import { segmentProbabilities, type SegmenterConfig } from "@amadeus/server/src/vad/segmenter.js";
import type { BargeInTrigger } from "./barge-in-rule.js";
import type { ClipTruth, EventKind, Span } from "./manifest.js";

/** The length of one Silero window: 512 samples at 16 kHz. Window `k` covers `[32k, 32k + 32)` ms. */
export const WINDOW_MS = 32;
/** The tolerance of a hand-placed label, in ms, on each side. */
export const LABEL_TOLERANCE_MS = 100;
/** The count of zero-probability windows after each turn slice. */
export const TAIL_PAD_WINDOWS = 94;
/** The silence after each turn slice, in ms. It is longer than the largest end silence of the sweep. */
export const TAIL_PAD_MS = TAIL_PAD_WINDOWS * WINDOW_MS;

/** The windows `[startWindow, endWindow)` of one turn. `offsetMs` is the clip time of `startWindow`. */
export interface TurnSlice {
  readonly turn: number;
  readonly startWindow: number;
  readonly endWindow: number;
  readonly offsetMs: number;
}

/** The class of a detector span, in priority sequence: turn, ack, event, background. */
export type SpanClass =
  | { readonly kind: "turn"; readonly turns: readonly number[] }
  | { readonly kind: "ack"; readonly acks: readonly number[] }
  | { readonly kind: "event"; readonly eventKind: EventKind; readonly events: readonly number[] }
  | { readonly kind: "background" };

export interface TurnEndResult extends Span {
  readonly turn: number;
  /** The clip times of all decisions in the slice of the turn. */
  readonly decisionsMs: readonly number[];
  /** The decisions `d` with `S < d < E - 100`. */
  readonly falseCutoffsMs: readonly number[];
  /** `d - E` for the first decision with `d >= E - 100`. `null` is a missed end. */
  readonly waitMs: number | null;
}

export interface PauseResult extends Span {
  readonly turn: number;
  readonly beforeLabel: number;
  readonly afterLabel: number;
  readonly lengthMs: number;
  readonly cut: boolean;
}

export interface EndOfTurnScore {
  readonly turns: readonly TurnEndResult[];
  readonly pauses: readonly PauseResult[];
  /** False cutoffs that no labeled pause contains. */
  readonly inLabelCutoffs: number;
  readonly missedEnds: number;
}

/** A `speech_start` of the server segmenter: `[startMs, confirmedAtMs]`. */
export interface OnsetSpan {
  readonly startMs: number;
  readonly confirmedAtMs: number;
}

export interface BargeInScore {
  /** For each turn: `triggerAtMs - S` of the first turn trigger, or `null` if no trigger hits the turn. */
  readonly onsetDelaysMs: readonly (number | null)[];
  /** For each ack of the truth: true if an ack trigger touches it. */
  readonly acksTriggered: readonly boolean[];
  /** For each event of the truth: true if an event trigger touches it. */
  readonly eventsTriggered: readonly boolean[];
  readonly backgroundTriggers: number;
  /** The clip time outside all speech labels and events. */
  readonly backgroundMs: number;
  /** The class of each trigger, in the sequence of the triggers. */
  readonly classes: readonly SpanClass[];
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high);
}

/** True if `[startMs, endMs]` touches the span widened by the label tolerance on each side. */
function touches(startMs: number, endMs: number, span: Span): boolean {
  return startMs <= span.endMs + LABEL_TOLERANCE_MS && endMs >= span.startMs - LABEL_TOLERANCE_MS;
}

/**
 * Gives one slice for each turn. A slice starts at the midpoint between the previous turn end and
 * the turn start (0 for the first turn). It stops at the midpoint between the turn end and the next
 * turn start (the clip end for the last turn). Each limit is the window `floor(ms / 32)`.
 */
export function turnSlices(truth: ClipTruth, windowCount: number): TurnSlice[] {
  return truth.turns.map((turn, i) => {
    const previous = truth.turns[i - 1];
    const next = truth.turns[i + 1];
    const startMs = previous === undefined ? 0 : (previous.endMs + turn.startMs) / 2;
    const startWindow = clamp(Math.floor(startMs / WINDOW_MS), 0, windowCount);
    const endWindow =
      next === undefined
        ? windowCount
        : clamp(Math.floor((turn.endMs + next.startMs) / 2 / WINDOW_MS), startWindow, windowCount);
    return { turn: turn.index, startWindow, endWindow, offsetMs: startWindow * WINDOW_MS };
  });
}

/** Classifies `[startMs, endMs]`: turn, then ack, then event, then background. Each label and event has ±100 ms. */
export function classifySpan(truth: ClipTruth, startMs: number, endMs: number): SpanClass {
  const labelAt = (index: number): Span | undefined => truth.labels[index - 1];

  const turns = truth.turns
    .filter((turn) => turn.labels.some((index) => {
      const label = labelAt(index);
      return label !== undefined && touches(startMs, endMs, label);
    }))
    .map((turn) => turn.index);
  if (turns.length > 0) {
    return { kind: "turn", turns };
  }

  const acks = truth.acks.filter((ack) => touches(startMs, endMs, ack)).map((ack) => ack.label);
  if (acks.length > 0) {
    return { kind: "ack", acks };
  }

  const events = truth.events.filter((event) => touches(startMs, endMs, event));
  const first = events[0];
  if (first !== undefined) {
    return { kind: "event", eventKind: first.kind, events: events.map((event) => event.index) };
  }
  return { kind: "background" };
}

/**
 * Gives the clip times in ms of the end-of-turn decisions of one turn slice, in ascending sequence.
 * `windows` holds the probabilities of `[slice.startWindow, slice.endWindow)`, then `TAIL_PAD_WINDOWS` windows of 0.
 * Window `k` of `windows` covers the clip time `[slice.offsetMs + 32k, slice.offsetMs + 32k + 32)` ms.
 */
export type SliceDecisions = (windows: readonly number[], slice: TurnSlice) => readonly number[];

/**
 * Runs the server segmenter on the slice of each turn, with 94 zero windows after it.
 *
 * - A decision is a `speech_end` with the reason `silence` or `max_duration`, at `decidedAtMs`.
 * - The other rules are the rules of `scoreEndOfTurnDecisions`.
 */
export function scoreEndOfTurn(
  truth: ClipTruth,
  probabilities: readonly number[],
  config: Partial<SegmenterConfig> = {},
): EndOfTurnScore {
  return scoreEndOfTurnDecisions(truth, probabilities, (windows, slice) =>
    segmentProbabilities(windows, config)
      .events.filter((event) => event.type === "speech_end" && event.reason !== "flush")
      .map((event) => (event.type === "speech_end" ? event.decidedAtMs : 0) + slice.offsetMs),
  );
}

/**
 * Scores the end-of-turn decisions of each turn slice. The slice has 94 zero windows after it.
 * `decisionsOf` gets one call for each turn slice, and gives the decisions of that slice.
 *
 * - A false cutoff is a decision `d` with `S < d < E - 100`.
 * - A labeled pause is cut if a false cutoff has `e_i <= d <= s_(i+1) + 100`.
 * - The wait time is `d - E` for the first decision with `d >= E - 100`.
 */
export function scoreEndOfTurnDecisions(
  truth: ClipTruth,
  probabilities: readonly number[],
  decisionsOf: SliceDecisions,
): EndOfTurnScore {
  const tail: number[] = Array.from({ length: TAIL_PAD_WINDOWS }, () => 0);
  const turns: TurnEndResult[] = [];
  const pauses: PauseResult[] = [];
  let inLabelCutoffs = 0;

  for (const slice of turnSlices(truth, probabilities.length)) {
    const turn = truth.turns[slice.turn - 1];
    if (turn === undefined) {
      continue;
    }
    const windows = [...probabilities.slice(slice.startWindow, slice.endWindow), ...tail];
    const decisionsMs = [...decisionsOf(windows, slice)];

    const falseCutoffsMs = decisionsMs.filter((d) => d > turn.startMs && d < turn.endMs - LABEL_TOLERANCE_MS);
    const turnPauses = truth.pauses.filter((pause) => pause.turn === turn.index);
    const inPause = (d: number, pause: Span): boolean => d >= pause.startMs && d <= pause.endMs + LABEL_TOLERANCE_MS;

    for (const pause of turnPauses) {
      pauses.push({ ...pause, cut: falseCutoffsMs.some((d) => inPause(d, pause)) });
    }
    inLabelCutoffs += falseCutoffsMs.filter((d) => !turnPauses.some((pause) => inPause(d, pause))).length;

    const end = decisionsMs.find((d) => d >= turn.endMs - LABEL_TOLERANCE_MS);
    turns.push({
      turn: turn.index,
      startMs: turn.startMs,
      endMs: turn.endMs,
      decisionsMs,
      falseCutoffsMs,
      waitMs: end === undefined ? null : end - turn.endMs,
    });
  }

  return {
    turns,
    pauses,
    inLabelCutoffs,
    missedEnds: turns.filter((turn) => turn.waitMs === null).length,
  };
}

/** Runs the server segmenter on the full clip. Gives each `speech_start` that touches no turn label (±100 ms). */
export function serverFalseOnsets(
  truth: ClipTruth,
  probabilities: readonly number[],
  config: Partial<SegmenterConfig> = {},
): OnsetSpan[] {
  const turnLabels = truth.turns.flatMap((turn) =>
    turn.labels.map((index) => truth.labels[index - 1]).filter((label) => label !== undefined),
  );
  const onsets: OnsetSpan[] = [];
  for (const event of segmentProbabilities(probabilities, config).events) {
    if (event.type !== "speech_start") {
      continue;
    }
    if (!turnLabels.some((label) => touches(event.startMs, event.confirmedAtMs, label))) {
      onsets.push({ startMs: event.startMs, confirmedAtMs: event.confirmedAtMs });
    }
  }
  return onsets;
}

/** The length of the union of the spans inside `[0, durationMs]`. */
function coveredMs(spans: readonly Span[], durationMs: number): number {
  const sorted = spans
    .map((span) => ({ startMs: clamp(span.startMs, 0, durationMs), endMs: clamp(span.endMs, 0, durationMs) }))
    .sort((a, b) => a.startMs - b.startMs);
  let total = 0;
  let runStart = 0;
  let runEnd = -1;
  for (const span of sorted) {
    if (span.startMs > runEnd) {
      total += Math.max(0, runEnd - runStart);
      runStart = span.startMs;
      runEnd = span.endMs;
    } else {
      runEnd = Math.max(runEnd, span.endMs);
    }
  }
  return total + Math.max(0, runEnd - runStart);
}

/**
 * Scores the client barge-in triggers of one clip.
 *
 * - A turn is hit if a turn trigger touches `[S - 100, E + 100]`. The onset delay is `triggerAtMs - S`.
 * - An ack or an event has a trigger if a trigger of its class touches it (±100 ms).
 * - Background triggers count against the clip time outside the speech labels and the events.
 */
export function scoreBargeIn(truth: ClipTruth, triggers: readonly BargeInTrigger[], durationMs: number): BargeInScore {
  if (!(durationMs >= 0)) {
    throw new RangeError(`durationMs must be 0 or more, got ${durationMs}`);
  }
  const classes = triggers.map((trigger) => classifySpan(truth, trigger.startMs, trigger.triggerAtMs));

  const onsetDelaysMs = truth.turns.map((turn) => {
    const hit = triggers.find(
      (trigger, i) => classes[i]?.kind === "turn" && touches(trigger.startMs, trigger.triggerAtMs, turn),
    );
    return hit === undefined ? null : hit.triggerAtMs - turn.startMs;
  });

  const acksTriggered = truth.acks.map((ack) =>
    classes.some((spanClass) => spanClass.kind === "ack" && spanClass.acks.includes(ack.label)),
  );
  const eventsTriggered = truth.events.map((event) =>
    classes.some((spanClass) => spanClass.kind === "event" && spanClass.events.includes(event.index)),
  );

  return {
    onsetDelaysMs,
    acksTriggered,
    eventsTriggered,
    backgroundTriggers: classes.filter((spanClass) => spanClass.kind === "background").length,
    backgroundMs: durationMs - coveredMs([...truth.labels, ...truth.events], durationMs),
    classes,
  };
}
