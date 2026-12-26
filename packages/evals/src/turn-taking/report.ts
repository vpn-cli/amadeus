import { DEFAULT_SEGMENTER_CONFIG } from "@amadeus/server/src/vad/segmenter.js";
import { DEFAULT_TURN_POLICY_CONFIG } from "@amadeus/server/src/vad/turn-policy.js";
import { DEFAULT_CLIENT_BARGE_IN_CONFIG } from "./barge-in-rule.js";
import type { DetectorScores } from "./detector-scores.js";
import { BACKGROUND_KINDS, EVENT_KINDS } from "./manifest.js";
import type { TextRulePoint, TurnPolicyRow } from "./policy-sweep.js";
import { LABEL_TOLERANCE_MS, TAIL_PAD_MS, TAIL_PAD_WINDOWS, WINDOW_MS } from "./score.js";
import { wilsonInterval } from "./stats.js";
import type { BargeInRow, ClipSummary, EndOfTurnRow } from "./sweep.js";

/** A rate with fewer samples than this gets a warning line. */
export const MIN_DECISION_N = 20;

const MS_PER_MINUTE = 60_000;

export interface TurnTakingReportInput {
  /** The command that makes the report. */
  readonly command: string;
  /** The model file, as a path from the repo root. */
  readonly modelFile: string;
  /** The first 16 hex characters of the SHA-256 of the model file. */
  readonly modelSha256Prefix: string;
  readonly clips: readonly ClipSummary[];
  readonly endOfTurn: readonly EndOfTurnRow[];
  readonly bargeIn: readonly BargeInRow[];
  /** `sweepTurnPolicy(clips)`, or `sweepTurnPolicy(clips, undefined, scores)` with `detectorScores`. Row 0 is the fixed wait. */
  readonly turnPolicy: readonly TurnPolicyRow[];
  /** `textRulePoints(clips)`. */
  readonly textRulePoints: readonly TextRulePoint[];
  /**
   * The scores of an external detector, read from a file. With this field, `turnPolicy` is
   * `sweepTurnPolicy(clips, undefined, scores)`, and the policy section gets the detector part and rows.
   * Without it, the report has no detector text.
   */
  readonly detectorScores?: { readonly file: string; readonly scores: DetectorScores };
}

function formatNumber(value: number | null): string {
  if (value === null) {
    return "n/a";
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatChange(value: number | null): string {
  if (value === null) {
    return "n/a";
  }
  return value > 0 ? `+${formatNumber(value)}` : formatNumber(value);
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** `k/n (p%, 95% CI low% to high%)`, or `n/a` for n = 0. */
export function formatRate(k: number, n: number): string {
  const interval = wilsonInterval(k, n);
  if (interval === null) {
    return "n/a";
  }
  return `${k}/${n} (${percent(k / n)}, 95% CI ${percent(interval.low)} to ${percent(interval.high)})`;
}

/** `k/n`, or `n/a` for n = 0. */
export function formatCount(k: number, n: number): string {
  return n === 0 ? "n/a" : `${k}/${n}`;
}

/** Triggers per minute with 2 decimals, or `n/a` for no background time. */
export function formatPerMinute(triggers: number, backgroundMs: number): string {
  return backgroundMs <= 0 ? "n/a" : (triggers / (backgroundMs / MS_PER_MINUTE)).toFixed(2);
}

function table(header: readonly string[], align: readonly ("l" | "r")[], rows: readonly (readonly string[])[]): string[] {
  return [
    `| ${header.join(" | ")} |`,
    `|${align.map((side) => (side === "r" ? "---:" : "---")).join("|")}|`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ];
}

function sampleLine(name: string, n: number): string {
  if (n === 0) {
    return `- ${name}: n = 0. The tables show n/a.`;
  }
  if (n < MIN_DECISION_N) {
    return `- ${name}: Warning: n = ${n}. Do not use this rate for a decision.`;
  }
  return `- ${name}: n = ${n}.`;
}

function headerSection(input: TurnTakingReportInput): string[] {
  const server = DEFAULT_SEGMENTER_CONFIG;
  const client = DEFAULT_CLIENT_BARGE_IN_CONFIG;
  return [
    "# Turn-taking report",
    "",
    `This file is generated. Do not edit it by hand. To make it again, run \`${input.command}\`.`,
    "",
    `- Model: \`${input.modelFile}\` (Silero VAD v6.3). SHA-256 prefix: \`${input.modelSha256Prefix}\`.`,
    `- Window: ${WINDOW_MS} ms (512 samples at 16 kHz). Label tolerance: ${LABEL_TOLERANCE_MS} ms on each side of a label or an event.`,
    `- Silence after each turn slice: ${TAIL_PAD_MS} ms (${TAIL_PAD_WINDOWS} windows of probability 0).`,
    `- Server segmenter values that do not change: \`onsetThreshold\` ${server.onsetThreshold}, \`minSpeechMs\` ${server.minSpeechMs}, \`pendingGapMs\` ${server.pendingGapMs}, \`maxSpeechMs\` ${server.maxSpeechMs}.`,
    `- Client barge-in values that do not change: \`negativeSpeechThreshold\` ${client.negativeSpeechThreshold}, \`redemptionMs\` ${client.redemptionMs}.`,
    `- Production values: server \`endSilenceMs\` ${server.endSilenceMs} and \`offsetThreshold\` ${server.offsetThreshold}; client \`positiveSpeechThreshold\` ${client.positiveSpeechThreshold} and \`minSpeechMs\` ${client.minSpeechMs}. The tables mark these rows with "(default)".`,
  ];
}

function dataSection(clips: readonly ClipSummary[]): string[] {
  const sum = (pick: (clip: ClipSummary) => number): number => clips.reduce((total, clip) => total + pick(clip), 0);
  const seconds = (ms: number): string => (ms / 1000).toFixed(2);
  const rows = clips.map((clip) => [
    clip.id,
    clip.background,
    seconds(clip.durationMs),
    String(clip.speechLabels),
    String(clip.turns),
    String(clip.pauses),
    String(clip.acks),
    String(clip.events),
  ]);
  rows.push([
    "Total",
    "",
    seconds(sum((clip) => clip.durationMs)),
    String(sum((clip) => clip.speechLabels)),
    String(sum((clip) => clip.turns)),
    String(sum((clip) => clip.pauses)),
    String(sum((clip) => clip.acks)),
    String(sum((clip) => clip.events)),
  ]);
  return [
    "## Data",
    "",
    ...table(
      ["Clip", "Background", "Duration (s)", "Speech labels", "Turns", "Labeled pauses", "Acks", "Events"],
      ["l", "l", "r", "r", "r", "r", "r", "r"],
      rows,
    ),
  ];
}

function sampleSection(input: TurnTakingReportInput): string[] {
  const sum = (pick: (clip: ClipSummary) => number): number => input.clips.reduce((total, clip) => total + pick(clip), 0);
  const turns = sum((clip) => clip.turns);
  const eventCounts = input.bargeIn[0]?.events;
  const background = input.bargeIn[0]?.background;
  const minutes = BACKGROUND_KINDS.map(
    (kind) => `${kind} ${((background?.[kind].backgroundMs ?? 0) / MS_PER_MINUTE).toFixed(2)} min`,
  ).join(", ");
  return [
    "## Sample size",
    "",
    sampleLine("Labeled pauses (pauses cut)", sum((clip) => clip.pauses)),
    sampleLine("Turns (turns cut, wait, turns hit, onset delay)", turns),
    sampleLine("Acks (acks with a trigger)", sum((clip) => clip.acks)),
    ...EVENT_KINDS.map((kind) => sampleLine(`Events of the kind ${kind} (events with a trigger)`, eventCounts?.[kind].n ?? 0)),
    `- Background time for the false triggers per minute: ${minutes}.`,
  ];
}

function termsSection(): string[] {
  return [
    "## Terms",
    "",
    "- `S` is the start of a turn (the start of its first label). `E` is the end of a turn (the end of its last label).",
    "- A decision is a `speech_end` of the server segmenter with the reason `silence` or `max_duration`, at its `decidedAtMs`.",
    `- A false cutoff is a decision \`d\` with \`S < d < E - ${LABEL_TOLERANCE_MS}\`.`,
    `- A labeled pause is cut if a false cutoff has \`e_i <= d <= s_(i+1) + ${LABEL_TOLERANCE_MS}\`. The pause is the gap between label \`i\` and label \`i+1\` of one turn.`,
    "- An in-label cutoff is a false cutoff that no labeled pause contains.",
    `- The wait is \`d - E\` for the first decision with \`d >= E - ${LABEL_TOLERANCE_MS}\`. A turn with no such decision is a missed end.`,
    "- A server false onset is a `speech_start` of a run on the full clip that touches no turn label. The span of the onset is `[startMs, confirmedAtMs]`.",
    "- A trigger is an `onSpeechRealStart` of the client barge-in rule. The client stops the agent playback on it.",
    `- A turn is hit if a trigger touches \`[S - ${LABEL_TOLERANCE_MS}, E + ${LABEL_TOLERANCE_MS}]\`. The onset delay is \`triggerAtMs - S\` of the first such trigger.`,
    "- Each trigger has one class, in this sequence: turn, ack, event, background. The span of a trigger is `[startMs, triggerAtMs]`. A span touches a label or an event if it overlaps it after the tolerance is added.",
    "- False triggers per minute: the background triggers, divided by the minutes of clip time outside the speech labels and the events.",
    "- A rate shows `k/n`, the percent and the Wilson 95% interval. For n = 0, the cell shows `n/a`.",
  ];
}

function endOfTurnSection(rows: readonly EndOfTurnRow[]): string[] {
  const offsets = [...new Set(rows.map((row) => row.offsetThreshold))];
  const lines = ["## End of turn: server segmenter"];
  for (const offset of offsets) {
    lines.push(
      "",
      `### offsetThreshold ${offset}`,
      "",
      ...table(
        [
          "endSilenceMs",
          "Effective (ms)",
          "Pauses cut",
          "Turns cut",
          "In-label cutoffs",
          "Wait median (ms)",
          "Wait p90 (ms)",
          "Wait n",
          "Median change (ms)",
          "Missed ends",
          "Server false onsets",
        ],
        ["l", "r", "l", "r", "r", "r", "r", "r", "r", "r", "r"],
        rows
          .filter((row) => row.offsetThreshold === offset)
          .map((row) => [
            row.isDefault ? `${row.endSilenceMs} (default)` : String(row.endSilenceMs),
            String(row.effectiveEndSilenceMs),
            formatRate(row.pausesCut, row.pauses),
            formatCount(row.turnsCut, row.turns),
            String(row.inLabelCutoffs),
            formatNumber(row.waitMedianMs),
            formatNumber(row.waitP90Ms),
            String(row.waitN),
            formatChange(row.waitMedianChangeMs),
            String(row.missedEnds),
            String(row.serverFalseOnsets),
          ]),
      ),
    );
  }
  return lines;
}

function pauseSection(rows: readonly EndOfTurnRow[]): string[] {
  const defaultRow = rows.find((row) => row.isDefault);
  const pauses = (defaultRow ?? rows[0])?.pauseOutcomes ?? [];
  const offset = DEFAULT_SEGMENTER_CONFIG.offsetThreshold;
  const sweepRows = rows
    .filter((row) => row.offsetThreshold === offset)
    .sort((a, b) => a.endSilenceMs - b.endSilenceMs);
  const lines = ["## Labeled pauses", ""];
  if (pauses.length === 0) {
    return [...lines, "No labeled pause."];
  }
  const sameAs = (a: { clipId: string; beforeLabel: number }, b: { clipId: string; beforeLabel: number }): boolean =>
    a.clipId === b.clipId && a.beforeLabel === b.beforeLabel;
  return [
    ...lines,
    ...table(
      ["Clip", "Labels", "Gap (ms)", "Cut at the default", `Smallest endSilenceMs with no cut (offsetThreshold ${offset})`],
      ["l", "l", "r", "l", "r"],
      pauses.map((pause) => {
        const cutAtDefault = defaultRow?.pauseOutcomes.find((outcome) => sameAs(outcome, pause))?.cut;
        const smallest = sweepRows.find((row) => row.pauseOutcomes.some((outcome) => sameAs(outcome, pause) && !outcome.cut));
        return [
          pause.clipId,
          `${pause.beforeLabel} to ${pause.afterLabel}`,
          String(pause.lengthMs),
          cutAtDefault === undefined ? "n/a" : cutAtDefault ? "yes" : "no",
          smallest === undefined ? "none in the grid" : String(smallest.endSilenceMs),
        ];
      }),
    ),
  ];
}

/** A table cell: each `|` of the text is written as `\|`. */
function cellText(text: string): string {
  return text.replaceAll("|", "\\|");
}

function pointName(point: TextRulePoint): string {
  return point.kind === "pause" ? `pause ${point.beforeLabel} to ${point.afterLabel}` : `end of turn ${point.turn}`;
}

function detectorName(detector: TurnPolicyRow["detector"]): string {
  if (detector === "none") {
    return "none (fixed wait)";
  }
  return detector === "text_rule" ? "text rule" : `${detector} (scores file)`;
}

/** The file score of the point of the set, or `null` for a null score or no equal point. */
function fileScore(scores: DetectorScores, point: TextRulePoint): number | null {
  const equal = scores.points.find(
    (item) =>
      item.clipId === point.clipId && item.turn === point.turn && item.kind === point.kind && item.atMs === point.atMs,
  );
  return equal?.score ?? null;
}

/** The lines of the detector before the line "This sweep selects no production value.". */
function detectorLines(detector: TurnTakingReportInput["detectorScores"]): string[] {
  if (detector === undefined) {
    return [];
  }
  return [
    `- Detector \`${detector.scores.detector}\`: the scores come from the file \`${detector.file}\`. This command does not run the detector.`,
    `- The detector score at the time \`t\` is the score of the last point of the turn at or before \`t + ${LABEL_TOLERANCE_MS}\` ms. Before the first point of a turn, there is no score.`,
  ];
}

/** The table of the detector score at each point of the set, with the empty line before it. */
function detectorPart(detector: TurnTakingReportInput["detectorScores"], points: readonly TextRulePoint[]): string[] {
  if (detector === undefined) {
    return [];
  }
  const { scores } = detector;
  return [
    "",
    `### Detector ${scores.detector} at each labeled pause and each turn end`,
    "",
    ...table(
      ["Clip", "Point", "Score"],
      ["l", "l", "r"],
      points.map((point) => {
        const score = fileScore(scores, point);
        return [point.clipId, pointName(point), score === null ? "n/a" : score.toFixed(3)];
      }),
    ),
  ];
}

function turnPolicySection(
  rows: readonly TurnPolicyRow[],
  points: readonly TextRulePoint[],
  detector: TurnTakingReportInput["detectorScores"],
): string[] {
  const policy = DEFAULT_TURN_POLICY_CONFIG;
  const fixed = rows[0];
  return [
    "## End of turn: policy with the text rule",
    "",
    "- The policy is `decideEndOfTurn` in `apps/server/src/vad/turn-policy.ts`. The detector is the text rule `scoreTurnText` in `apps/server/src/pipeline/turn-text-rule.ts`.",
    `- The transcript at the time \`t\` is the text of the labels of the turn that end at or before \`t + ${LABEL_TOLERANCE_MS}\` ms. No STT runs.`,
    "- The silence starts after the last window with a probability of `offsetThreshold` or more. At each window of silence, the policy gets the silence and the score of the transcript.",
    "- A score of `completeThreshold` or more gives the wait `completeSilenceMs`. A score of `incompleteThreshold` or less gives the wait `incompleteSilenceMs`. A different score gives the wait `endSilenceMs`.",
    `- Values that do not change: \`endSilenceMs\` ${policy.endSilenceMs}, \`completeThreshold\` ${policy.completeThreshold}, \`incompleteThreshold\` ${policy.incompleteThreshold} and the server \`offsetThreshold\` ${DEFAULT_SEGMENTER_CONFIG.offsetThreshold}.`,
    '- The row "none (fixed wait)" has no detector score. Thus it ends each turn after `endSilenceMs` of silence, as the server does.',
    '- The terms of the section "Terms" apply. The median change is the wait median minus the wait median of the row "none (fixed wait)".',
    sampleLine("Policy sweep: labeled pauses (pauses cut)", fixed?.pauses ?? 0),
    sampleLine("Policy sweep: turns (turns cut, wait)", fixed?.turns ?? 0),
    ...detectorLines(detector),
    "- This sweep selects no production value.",
    "",
    "### Text rule at each labeled pause and each turn end",
    "",
    ...table(
      ["Clip", "Point", "Transcript", "Rule", "Score"],
      ["l", "l", "l", "l", "r"],
      points.map((point) => [
        point.clipId,
        pointName(point),
        cellText(point.transcript),
        point.rule,
        formatNumber(point.score),
      ]),
    ),
    ...detectorPart(detector, points),
    "",
    "### Policy sweep",
    "",
    ...table(
      [
        "Detector",
        "completeSilenceMs",
        "incompleteSilenceMs",
        "Pauses cut",
        "Turns cut",
        "In-label cutoffs",
        "Wait median (ms)",
        "Wait p90 (ms)",
        "Wait n",
        "Median change (ms)",
        "Missed ends",
      ],
      ["l", "r", "r", "l", "l", "r", "r", "r", "r", "r", "r"],
      rows.map((row) => [
        detectorName(row.detector),
        String(row.completeSilenceMs),
        String(row.incompleteSilenceMs),
        formatRate(row.pausesCut, row.pauses),
        formatRate(row.turnsCut, row.turns),
        String(row.inLabelCutoffs),
        formatNumber(row.waitMedianMs),
        formatNumber(row.waitP90Ms),
        String(row.waitN),
        formatChange(row.waitMedianChangeMs),
        String(row.missedEnds),
      ]),
    ),
  ];
}

function bargeInSection(rows: readonly BargeInRow[]): string[] {
  return [
    "## Barge-in: client rule",
    "",
    ...table(
      [
        "Positive threshold",
        "minSpeechMs",
        "Turns hit",
        "Onset delay median (ms)",
        "Onset delay p90 (ms)",
        "Acks with a trigger",
        ...EVENT_KINDS.map((kind) => `Events: ${kind}`),
        ...BACKGROUND_KINDS.map((kind) => `False triggers per min: ${kind}`),
      ],
      ["l", "l", "r", "r", "r", "r", ...EVENT_KINDS.map((): "r" => "r"), ...BACKGROUND_KINDS.map((): "r" => "r")],
      rows.map((row) => [
        String(row.positiveSpeechThreshold),
        row.isDefault ? `${row.minSpeechMs} (default)` : String(row.minSpeechMs),
        formatCount(row.turnsHit, row.turns),
        formatNumber(row.onsetDelayMedianMs),
        formatNumber(row.onsetDelayP90Ms),
        formatCount(row.acksTriggered, row.acks),
        ...EVENT_KINDS.map((kind) => formatCount(row.events[kind].k, row.events[kind].n)),
        ...BACKGROUND_KINDS.map((kind) => formatPerMinute(row.background[kind].triggers, row.background[kind].backgroundMs)),
      ]),
    ),
  ];
}

function limitsSection(): string[] {
  return [
    "## Limits",
    "",
    `- A person put the labels in Audacity by hand. A label can be wrong by approximately ${LABEL_TOLERANCE_MS} ms.`,
    "- The client runs Silero v5 in the browser on its own resampled stream. This report uses the server Silero v6.3 probabilities of the 16 kHz WAV files. Thus the barge-in numbers are approximate.",
    `- The score adds ${TAIL_PAD_MS} ms of probability 0 after each turn slice. This is perfect silence. Room noise above the offset threshold can make a real wait longer.`,
    "- The wait starts at the hand label end, not at the last voiced window. It is not equal to `vad_end_ms` of the production metrics.",
    "- All clips come from one laptop mic in one room.",
    "- The policy sweep uses the label text as the transcript. A live STT gives a partial transcript later, and its words and punctuation can be different.",
    "- A person typed the punctuation of the labels, and the text rule reads it.",
    "- The policy is not in the server runtime. The server uses the fixed wait.",
  ];
}

/** Writes the report as Markdown. The text has no date, so two runs on the same data give the same file. */
export function renderTurnTakingReport(input: TurnTakingReportInput): string {
  const sections = [
    headerSection(input),
    dataSection(input.clips),
    sampleSection(input),
    termsSection(),
    endOfTurnSection(input.endOfTurn),
    pauseSection(input.endOfTurn),
    turnPolicySection(input.turnPolicy, input.textRulePoints, input.detectorScores),
    bargeInSection(input.bargeIn),
    limitsSection(),
  ];
  return `${sections.map((section) => section.join("\n")).join("\n\n")}\n`;
}
