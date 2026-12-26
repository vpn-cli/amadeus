// The labeled points of the turn-taking set: each pause inside a turn and each turn end.
// This module is pure: no file access, no clock. The caller reads the files.
//
// The rules are copies of the rules of the eval (the spike does not import a file of packages/ or apps/):
// - parseLabels: parseAudacityLabels of apps/server/src/adapters/fakes/fake-vad.ts.
// - pointsOfSet: the turns and pauses of buildClipTruth of packages/evals/src/turn-taking/manifest.ts.

export interface Label {
  /** 1-based index of the label line (comment lines and empty lines are not counted). */
  readonly index: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface ScorePoint {
  /** The file name of the WAV file without `.wav`. */
  readonly clipId: string;
  /** The WAV path from the repo root, as in the manifest. */
  readonly wav: string;
  /** 1-based index of the turn in the clip. */
  readonly turn: number;
  readonly kind: "pause" | "turn_end";
  /** For a pause: the label before the gap. For a turn end: null. */
  readonly beforeLabel: number | null;
  /** For a pause: the label after the gap. For a turn end: null. */
  readonly afterLabel: number | null;
  /** The time of the point: the end of the label before the gap, or the end of the last label of the turn. */
  readonly atMs: number;
  /** The start of the first label of the turn. */
  readonly turnStartMs: number;
  /** For a pause: the start of the label after the gap. For a turn end: null. */
  readonly limitMs: number | null;
}

/** Parses an Audacity label file: `start seconds <whitespace> end seconds <whitespace> text`. */
export function parseLabels(text: string): Label[] {
  const labels: Label[] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]?.trim() ?? "";
    if (raw.length === 0 || raw.startsWith("#")) continue;
    const match = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(raw);
    if (!match) throw new Error(`Invalid Audacity label on line ${i + 1}: "${raw}"`);
    const startSec = Number(match[1]);
    const endSec = Number(match[2]);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec < startSec) {
      throw new Error(`Invalid Audacity timestamps on line ${i + 1}: "${raw}"`);
    }
    const index = labels.length + 1;
    labels.push({
      index,
      startMs: Math.round(startSec * 1000),
      endMs: Math.round(endSec * 1000),
      text: (match[3] ?? "").trim() || `label_${index}`,
    });
  }
  return labels;
}

interface ManifestClip {
  readonly wav: string;
  readonly turns?: readonly (readonly number[])[];
  readonly acks?: readonly number[];
}

function isIndexList(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => Number.isInteger(item) && (item as number) > 0);
}

function readManifest(manifestJson: string): ManifestClip[] {
  const json: unknown = JSON.parse(manifestJson);
  const clips = (json as { clips?: unknown } | null)?.clips;
  if (!Array.isArray(clips)) throw new Error("The manifest has no array `clips`.");
  return clips.map((clip: unknown, i) => {
    const entry = clip as { wav?: unknown; turns?: unknown; acks?: unknown } | null;
    if (typeof entry?.wav !== "string" || !entry.wav.endsWith(".wav")) {
      throw new Error(`clips[${i}]: the field \`wav\` must be a path that ends with .wav`);
    }
    if (entry.turns !== undefined && !(Array.isArray(entry.turns) && entry.turns.every((group) => isIndexList(group) && group.length > 0))) {
      throw new Error(`clips[${i}]: the field \`turns\` must be groups of label indexes`);
    }
    if (entry.acks !== undefined && !isIndexList(entry.acks)) {
      throw new Error(`clips[${i}]: the field \`acks\` must be label indexes`);
    }
    return { wav: entry.wav, turns: entry.turns as number[][] | undefined, acks: entry.acks };
  });
}

function clipIdOf(wav: string): string {
  const name = wav.split("/").at(-1) ?? wav;
  return name.slice(0, -".wav".length);
}

/**
 * Gives the points of the set, in manifest sequence, then turn sequence:
 * one `pause` for each gap between 2 consecutive labels of a turn, then one `turn_end`.
 * `labelsTextOf` gets the WAV path of a clip and gives the text of its `<clip>.labels.txt`.
 */
export function pointsOfSet(manifestJson: string, labelsTextOf: (wav: string) => string): ScorePoint[] {
  const points: ScorePoint[] = [];
  for (const clip of readManifest(manifestJson)) {
    const clipId = clipIdOf(clip.wav);
    const labels = parseLabels(labelsTextOf(clip.wav));
    const labelAt = (index: number): Label => {
      const label = labels[index - 1];
      if (label === undefined) throw new Error(`${clipId}: label ${index} is out of range (the clip has ${labels.length} labels)`);
      return label;
    };
    const acks = new Set(clip.acks ?? []);
    const groups = clip.turns ?? labels.filter((label) => !acks.has(label.index)).map((label) => [label.index]);

    groups.forEach((group, g) => {
      const turn = g + 1;
      const first = labelAt(group[0] ?? 0);
      for (let i = 1; i < group.length; i += 1) {
        const before = labelAt(group[i - 1] ?? 0);
        const after = labelAt(group[i] ?? 0);
        points.push({
          clipId,
          wav: clip.wav,
          turn,
          kind: "pause",
          beforeLabel: before.index,
          afterLabel: after.index,
          atMs: before.endMs,
          turnStartMs: first.startMs,
          limitMs: after.startMs,
        });
      }
      const last = labelAt(group.at(-1) ?? 0);
      points.push({
        clipId,
        wav: clip.wav,
        turn,
        kind: "turn_end",
        beforeLabel: null,
        afterLabel: null,
        atMs: last.endMs,
        turnStartMs: first.startMs,
        limitMs: null,
      });
    });
  }
  return points;
}
