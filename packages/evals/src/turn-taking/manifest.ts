import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAudacityLabels, type VadLabel } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import { z } from "zod";
import { formatIssuePath } from "../scenario.js";

/** The version of the manifest format. A manifest with another version is rejected. */
export const TURN_TAKING_MANIFEST_VERSION = 1 as const;

/** The kinds of non-speech event. The text of each line of `<clip>.events.txt` is one of these kinds. */
export const EVENT_KINDS = ["cough", "throat", "breath", "laugh", "echo", "noise"] as const;

/** The kinds of sound in a clip outside its labels and events. */
export const BACKGROUND_KINDS = ["room", "noise", "cough", "echo"] as const;

export type EventKind = (typeof EVENT_KINDS)[number];
export type BackgroundKind = (typeof BACKGROUND_KINDS)[number];

/** The repo root, from the location of this file. */
export const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../../../", import.meta.url)));

/** The committed manifest of the turn-taking set. */
export const DEFAULT_TURN_TAKING_MANIFEST = fileURLToPath(new URL("../../turn-taking/clips.json", import.meta.url));

function isRepoRelativeWavPath(value: string): boolean {
  if (!value.endsWith(".wav") || value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
    return false;
  }
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** A 1-based index of a line of `<clip>.labels.txt`. */
const LabelIndexSchema = z.number().int().positive();

export const TurnTakingClipSchema = z
  .object({
    /** The WAV file, as a path from the repo root with `/` separators. */
    wav: z.string().refine(isRepoRelativeWavPath, {
      message: "Must be a path from the repo root with / separators that ends with .wav",
    }),
    background: z.enum(BACKGROUND_KINDS),
    /** Groups of consecutive label indexes. If absent, each label that is not an ack is one turn. */
    turns: z.array(z.array(LabelIndexSchema).min(1)).optional(),
    /** Label indexes of acknowledgements ("mm-hm", "okay"). An ack is not a turn. */
    acks: z.array(LabelIndexSchema).optional(),
  })
  .strict();

export const TurnTakingManifestSchema = z
  .object({
    version: z.literal(TURN_TAKING_MANIFEST_VERSION),
    clips: z.array(TurnTakingClipSchema).min(1),
  })
  .strict();

export type TurnTakingClipEntry = z.infer<typeof TurnTakingClipSchema>;
export type TurnTakingManifest = z.infer<typeof TurnTakingManifestSchema>;

/** A time interval in ms from the start of the clip. */
export interface Span {
  readonly startMs: number;
  readonly endMs: number;
}

/** One line of `<clip>.labels.txt`. `index` is 1-based. */
export interface SpeechLabel extends Span {
  readonly index: number;
  readonly text: string;
}

/** One or more consecutive speech labels. `index` is 1-based. `labels` holds 1-based label indexes. */
export interface Turn extends Span {
  readonly index: number;
  readonly labels: readonly number[];
}

/** The gap between two consecutive labels of one turn: from the end of `beforeLabel` to the start of `afterLabel`. */
export interface Pause extends Span {
  readonly turn: number;
  readonly beforeLabel: number;
  readonly afterLabel: number;
  readonly lengthMs: number;
}

/** A speech label that the manifest lists in `acks`. */
export interface AckSpan extends Span {
  readonly label: number;
  readonly text: string;
}

/** One line of `<clip>.events.txt`. `index` is 1-based. */
export interface EventSpan extends Span {
  readonly index: number;
  readonly kind: EventKind;
}

/** The labeled truth of one clip. */
export interface ClipTruth {
  readonly labels: readonly SpeechLabel[];
  readonly turns: readonly Turn[];
  readonly pauses: readonly Pause[];
  readonly acks: readonly AckSpan[];
  readonly events: readonly EventSpan[];
}

/** One clip of the set, with its truth. */
export interface TurnTakingClip {
  /** The file name of the WAV file without `.wav`. */
  readonly id: string;
  /** The WAV path from the repo root, with `/` separators. */
  readonly wav: string;
  /** The absolute WAV path. */
  readonly wavPath: string;
  readonly background: BackgroundKind;
  readonly truth: ClipTruth;
}

/** Thrown when the set is not valid. `problems` has one line for each problem. */
export class TurnTakingSetError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Turn-taking set problems (${problems.length}):\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "TurnTakingSetError";
    this.problems = problems;
  }
}

function isEventKind(text: string): text is EventKind {
  return (EVENT_KINDS as readonly string[]).includes(text);
}

function isConsecutiveAscending(group: readonly number[]): boolean {
  return group.every((value, i) => i === 0 || value === (group[i - 1] ?? 0) + 1);
}

/**
 * Builds the truth of one clip from its manifest entry, its speech labels and its events.
 *
 * The function examines all values before it throws, so one `TurnTakingSetError` lists all problems:
 * a label index out of range, a turn that is not ascending and consecutive, turns out of sequence,
 * a label in two groups, a label in no group that is not an ack, labels that overlap or are not sorted,
 * and an unknown event kind.
 */
export function buildClipTruth(
  entry: Pick<TurnTakingClipEntry, "turns" | "acks">,
  labels: readonly VadLabel[],
  events: readonly VadLabel[],
): ClipTruth {
  const problems: string[] = [];
  const count = labels.length;
  const speech: SpeechLabel[] = labels.map((label, i) => ({
    index: i + 1,
    startMs: label.startMs,
    endMs: label.endMs,
    text: label.text,
  }));

  for (let i = 1; i < speech.length; i += 1) {
    const before = speech[i - 1];
    const after = speech[i];
    if (before !== undefined && after !== undefined && after.startMs < before.endMs) {
      problems.push(
        `labels: label ${after.index} starts at ${after.startMs} ms, before the end of label ${before.index} at ${before.endMs} ms`,
      );
    }
  }

  const ackSet = new Set<number>();
  (entry.acks ?? []).forEach((value, j) => {
    if (value > count) {
      problems.push(`acks[${j}]: label ${value} is out of range (the clip has ${count} labels)`);
    } else if (ackSet.has(value)) {
      problems.push(`acks[${j}]: label ${value} is in acks two times`);
    }
    ackSet.add(value);
  });

  const groups: number[][] =
    entry.turns?.map((group) => [...group]) ??
    speech.filter((label) => !ackSet.has(label.index)).map((label) => [label.index]);

  const groupOf = new Map<number, number>();
  groups.forEach((group, g) => {
    group.forEach((value, j) => {
      if (value > count) {
        problems.push(`turns[${g}][${j}]: label ${value} is out of range (the clip has ${count} labels)`);
      }
      const first = groupOf.get(value);
      if (first !== undefined) {
        problems.push(`turns[${g}]: label ${value} is also in turns[${first}]`);
      } else {
        groupOf.set(value, g);
      }
      if (ackSet.has(value)) {
        problems.push(`turns[${g}]: label ${value} is also in acks`);
      }
    });
    if (!isConsecutiveAscending(group)) {
      problems.push(`turns[${g}]: the labels of a turn must be consecutive and ascending, got [${group.join(", ")}]`);
    }
    const previous = groups[g - 1];
    if (previous !== undefined && (group[0] ?? 0) < (previous[0] ?? 0)) {
      problems.push(`turns[${g}]: the turns must be in the sequence of the labels`);
    }
  });

  for (const label of speech) {
    if (!groupOf.has(label.index) && !ackSet.has(label.index)) {
      problems.push(`label ${label.index} is in no turn and is not an ack`);
    }
  }

  const eventSpans: EventSpan[] = [];
  events.forEach((event, i) => {
    if (isEventKind(event.text)) {
      eventSpans.push({ index: i + 1, kind: event.text, startMs: event.startMs, endMs: event.endMs });
    } else {
      problems.push(`events: event ${i + 1} has the unknown kind "${event.text}" (use one of: ${EVENT_KINDS.join(", ")})`);
    }
  });

  if (problems.length > 0) {
    throw new TurnTakingSetError(problems);
  }

  const labelAt = (index: number): SpeechLabel => {
    const label = speech[index - 1];
    if (label === undefined) {
      throw new Error(`label ${index} is out of range`);
    }
    return label;
  };

  const turns: Turn[] = groups.map((group, g) => ({
    index: g + 1,
    labels: group,
    startMs: labelAt(group[0] ?? 0).startMs,
    endMs: labelAt(group.at(-1) ?? 0).endMs,
  }));

  const pauses: Pause[] = [];
  for (const turn of turns) {
    for (let i = 1; i < turn.labels.length; i += 1) {
      const before = labelAt(turn.labels[i - 1] ?? 0);
      const after = labelAt(turn.labels[i] ?? 0);
      pauses.push({
        turn: turn.index,
        beforeLabel: before.index,
        afterLabel: after.index,
        startMs: before.endMs,
        endMs: after.startMs,
        lengthMs: after.startMs - before.endMs,
      });
    }
  }

  const acks: AckSpan[] = [...ackSet]
    .sort((a, b) => a - b)
    .map((index) => {
      const label = labelAt(index);
      return { label: index, text: label.text, startMs: label.startMs, endMs: label.endMs };
    });

  return { labels: speech, turns, pauses, acks, events: eventSpans };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMissingFile(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function displayPath(file: string, repoRoot: string): string {
  const relative = path.relative(repoRoot, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? file : relative.split(path.sep).join("/");
}

/** Reads a label file of a clip. Gives `null` if the file is optional and does not exist. */
async function readLabels(
  file: string,
  shown: string,
  optional: boolean,
  problems: string[],
): Promise<readonly VadLabel[] | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (optional && isMissingFile(err)) {
      return [];
    }
    problems.push(`cannot read ${shown} (${errorText(err)})`);
    return null;
  }
  try {
    return parseAudacityLabels(text);
  } catch (err) {
    problems.push(`${shown}: ${errorText(err)}`);
    return null;
  }
}

/**
 * Loads the manifest and the label files of each clip.
 *
 * The labels file `<clip>.labels.txt` must exist (it can be empty). The events file `<clip>.events.txt`
 * is optional. The function examines all clips before it throws, so one `TurnTakingSetError` lists all problems.
 */
export async function loadTurnTakingSet(
  manifestPath: string = DEFAULT_TURN_TAKING_MANIFEST,
  repoRoot: string = REPO_ROOT,
): Promise<readonly TurnTakingClip[]> {
  const shownManifest = displayPath(manifestPath, repoRoot);
  let json: unknown;
  try {
    json = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (err) {
    throw new TurnTakingSetError([`${shownManifest}: cannot read the manifest (${errorText(err)})`]);
  }

  const parsed = TurnTakingManifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new TurnTakingSetError(
      parsed.error.issues.map((issue) => `${shownManifest}: ${formatIssuePath(issue.path)}: ${issue.message}`),
    );
  }

  const problems: string[] = [];
  const clips: TurnTakingClip[] = [];
  const seen = new Set<string>();

  for (const entry of parsed.data.clips) {
    const id = path.posix.basename(entry.wav, ".wav");
    if (seen.has(id)) {
      problems.push(`${id}: duplicate clip id (two wav paths have the file name ${id}.wav)`);
      continue;
    }
    seen.add(id);

    const base = entry.wav.slice(0, -".wav".length);
    const wavPath = path.join(repoRoot, entry.wav);
    const clipProblems: string[] = [];
    try {
      await access(wavPath);
    } catch (err) {
      clipProblems.push(`cannot read ${entry.wav} (${errorText(err)})`);
    }
    const labels = await readLabels(path.join(repoRoot, `${base}.labels.txt`), `${base}.labels.txt`, false, clipProblems);
    const events = await readLabels(path.join(repoRoot, `${base}.events.txt`), `${base}.events.txt`, true, clipProblems);

    if (labels !== null && events !== null) {
      try {
        const truth = buildClipTruth(entry, labels, events);
        if (clipProblems.length === 0) {
          clips.push({ id, wav: entry.wav, wavPath, background: entry.background, truth });
        }
      } catch (err) {
        if (!(err instanceof TurnTakingSetError)) {
          throw err;
        }
        clipProblems.push(...err.problems);
      }
    }
    problems.push(...clipProblems.map((problem) => `${id}: ${problem}`));
  }

  if (problems.length > 0) {
    throw new TurnTakingSetError(problems);
  }
  return clips;
}
