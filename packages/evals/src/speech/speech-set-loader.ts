import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateWhiteNoise, int16ToFloat32, meanPower, parseWav } from "@amadeus/audio";
import { parseAudacityLabels, type VadLabel } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import { z } from "zod";
import { normalizeTranscript } from "./normalize.js";
import { findOrderIds } from "./order-id.js";
import { buildRoundTripInput } from "./round-trip.js";
import {
  parseSpeechSet,
  type SpeechClip,
  type SpeechClipSegment,
  type SpeechNoiseSource,
  type SpeechRoundTripEntry,
  type SpeechSet,
} from "./speech-set.js";

/** The speech set file of this package. */
export const DEFAULT_SPEECH_SET_FILE = fileURLToPath(new URL("../../speech/speech-set.json", import.meta.url));

/** The repo root. All paths in the speech set are relative to it. */
export const DEFAULT_SPEECH_ROOT_DIR = fileURLToPath(new URL("../../../../", import.meta.url));

/** The length of the white noise of a `white` noise source, in ms. */
export const SPEECH_WHITE_NOISE_MS = 10_000;

/** Thrown when the speech set is not valid. `problems` has one line for each problem. */
export class SpeechSetLoadError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Speech set problems (${problems.length}):\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "SpeechSetLoadError";
    this.problems = problems;
  }
}

export interface LoadedSpeechSet {
  readonly set: SpeechSet;
  /** The path of the speech set file. */
  readonly file: string;
  /** The directory that the paths of the set are relative to. */
  readonly rootDir: string;
}

/**
 * A small reader of the bench manifest. It keeps 4 fields of each clip and ignores the other fields.
 *
 * The full schema is `BenchManifestSchema` in `apps/server/scripts/gen-bench-fixture.ts`. This module does not
 * import it, because that script imports the adapter factory, and the factory loads `onnxruntime-node`.
 */
const BenchManifestReaderSchema = z.object({
  clips: z.array(
    z.object({
      index: z.number().int(),
      file: z.string(),
      text: z.string(),
      expectedOrderId: z.string().nullable(),
    }),
  ),
});

type BenchManifestClip = z.infer<typeof BenchManifestReaderSchema>["clips"][number];

interface PcmWav {
  readonly samples: Int16Array;
  readonly sampleRate: number;
}

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: string };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resolveRepoPath(rootDir: string, repoPath: string): string {
  return path.join(rootDir, ...repoPath.split("/"));
}

function msToSample(ms: number, sampleRate: number): number {
  return Math.round((ms * sampleRate) / 1000);
}

function formatId(id: string | null): string {
  return id === null ? "null" : `"${id}"`;
}

function formatIds(ids: readonly string[]): string {
  return `[${ids.map((id) => `"${id}"`).join(", ")}]`;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function stemOfWav(wavPath: string): string {
  return wavPath.replace(/\.wav$/, "");
}

function stemOfLabels(labelsPath: string): string {
  return labelsPath.endsWith(".labels.txt") ? labelsPath.slice(0, -".labels.txt".length) : labelsPath.replace(/\.[^./]*$/, "");
}

async function readPcmWav(rootDir: string, wavPath: string, sampleRate: number): Promise<Outcome<PcmWav>> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(resolveRepoPath(rootDir, wavPath));
  } catch (err) {
    return { ok: false, problem: `cannot read ${wavPath} (${errorText(err)})` };
  }
  let wav: ReturnType<typeof parseWav>;
  try {
    wav = parseWav(bytes);
  } catch (err) {
    return { ok: false, problem: `${wavPath} is not a valid WAV file (${errorText(err)})` };
  }
  if (!(wav.samples instanceof Int16Array) || wav.channels !== 1 || wav.sampleRate !== sampleRate) {
    return {
      ok: false,
      problem: `${wavPath} must be pcm16, mono, ${sampleRate} Hz (it is ${wav.format}, ${wav.channels} channels, ${wav.sampleRate} Hz)`,
    };
  }
  return { ok: true, value: { samples: wav.samples, sampleRate: wav.sampleRate } };
}

function cutSegment(wav: PcmWav, segment: SpeechClipSegment | undefined): Int16Array {
  if (segment === undefined) {
    return wav.samples;
  }
  return wav.samples.subarray(msToSample(segment.startMs, wav.sampleRate), msToSample(segment.endMs, wav.sampleRate));
}

function segmentProblem(wavPath: string, wav: PcmWav, segment: SpeechClipSegment | undefined): string | null {
  if (segment === undefined || msToSample(segment.endMs, wav.sampleRate) <= wav.samples.length) {
    return null;
  }
  const fileMs = (wav.samples.length * 1000) / wav.sampleRate;
  return `the segment ends at ${segment.endMs} ms, after the end of ${wavPath} (${fileMs.toFixed(1)} ms)`;
}

/** Reads each file one time, and keeps the outcome for the next rows that use the same file. */
class FileCache {
  readonly #wavs = new Map<string, Outcome<PcmWav>>();
  readonly #manifests = new Map<string, Outcome<readonly BenchManifestClip[]>>();
  readonly #labels = new Map<string, Outcome<readonly VadLabel[]>>();
  readonly #rootDir: string;
  readonly #sampleRate: number;

  constructor(rootDir: string, sampleRate: number) {
    this.#rootDir = rootDir;
    this.#sampleRate = sampleRate;
  }

  async wav(wavPath: string): Promise<Outcome<PcmWav>> {
    let outcome = this.#wavs.get(wavPath);
    if (outcome === undefined) {
      outcome = await readPcmWav(this.#rootDir, wavPath, this.#sampleRate);
      this.#wavs.set(wavPath, outcome);
    }
    return outcome;
  }

  async manifest(manifestPath: string): Promise<Outcome<readonly BenchManifestClip[]>> {
    let outcome = this.#manifests.get(manifestPath);
    if (outcome === undefined) {
      outcome = await this.#readManifest(manifestPath);
      this.#manifests.set(manifestPath, outcome);
    }
    return outcome;
  }

  async labels(labelsPath: string): Promise<Outcome<readonly VadLabel[]>> {
    let outcome = this.#labels.get(labelsPath);
    if (outcome === undefined) {
      outcome = await this.#readLabels(labelsPath);
      this.#labels.set(labelsPath, outcome);
    }
    return outcome;
  }

  async #readManifest(manifestPath: string): Promise<Outcome<readonly BenchManifestClip[]>> {
    let json: unknown;
    try {
      json = JSON.parse(await readFile(resolveRepoPath(this.#rootDir, manifestPath), "utf8"));
    } catch (err) {
      return { ok: false, problem: `cannot read the manifest ${manifestPath} as JSON (${errorText(err)})` };
    }
    const result = BenchManifestReaderSchema.safeParse(json);
    if (!result.success) {
      const issue = result.error.issues[0];
      return { ok: false, problem: `the manifest ${manifestPath} is not valid (${issue?.message ?? "unknown issue"})` };
    }
    return { ok: true, value: result.data.clips };
  }

  async #readLabels(labelsPath: string): Promise<Outcome<readonly VadLabel[]>> {
    try {
      return { ok: true, value: parseAudacityLabels(await readFile(resolveRepoPath(this.#rootDir, labelsPath), "utf8")) };
    } catch (err) {
      return { ok: false, problem: `cannot read the label file ${labelsPath} (${errorText(err)})` };
    }
  }
}

function textProblems(text: string, orderId: string | null): string[] {
  const problems: string[] = [];
  if (normalizeTranscript(text).length === 0) {
    problems.push("the text has no words after normalization");
  }
  const ids = findOrderIds(text);
  const expected = orderId === null ? [] : [orderId];
  if (!sameList(ids, expected)) {
    problems.push(`the text has the order IDs ${formatIds(ids)}, but orderId is ${formatId(orderId)}`);
  }
  return problems;
}

async function benchSourceProblems(
  clip: SpeechClip,
  source: { readonly manifest: string; readonly index: number },
  cache: FileCache,
): Promise<string[]> {
  const manifest = await cache.manifest(source.manifest);
  if (!manifest.ok) {
    return [manifest.problem];
  }
  const entry = manifest.value.find((candidate) => candidate.index === source.index);
  if (entry === undefined) {
    return [`the manifest ${source.manifest} has no clip with index ${source.index}`];
  }
  const problems: string[] = [];
  const entryWav = path.posix.join(path.posix.dirname(source.manifest), entry.file);
  if (entryWav !== clip.wav) {
    problems.push(`the file of manifest clip ${source.index} is ${entryWav}, not ${clip.wav}`);
  }
  if (entry.text !== clip.text) {
    problems.push(`the text is not the text of manifest clip ${source.index}: ${JSON.stringify(entry.text)}`);
  }
  if (entry.expectedOrderId !== clip.orderId) {
    problems.push(
      `orderId is ${formatId(clip.orderId)}, but manifest clip ${source.index} has ${formatId(entry.expectedOrderId)}`,
    );
  }
  if (clip.segment !== undefined) {
    problems.push("a bench clip must have no segment");
  }
  return problems;
}

async function audacitySourceProblems(
  clip: SpeechClip,
  source: { readonly labels: string; readonly index: number },
  cache: FileCache,
): Promise<string[]> {
  if (stemOfLabels(source.labels) !== stemOfWav(clip.wav)) {
    return [`the label file ${source.labels} is not the label file of ${clip.wav}`];
  }
  const labels = await cache.labels(source.labels);
  if (!labels.ok) {
    return [labels.problem];
  }
  const label = labels.value.find((candidate) => candidate.index === source.index);
  if (label === undefined) {
    return [`the label file ${source.labels} has no label with index ${source.index}`];
  }
  const problems: string[] = [];
  const labelRange = `${label.startMs} to ${label.endMs} ms`;
  if (clip.segment === undefined) {
    problems.push(`an audacity clip must have the segment of its label (${labelRange})`);
  } else if (clip.segment.startMs !== label.startMs || clip.segment.endMs !== label.endMs) {
    problems.push(
      `the segment ${clip.segment.startMs} to ${clip.segment.endMs} ms is not the range of label ${source.index} (${labelRange})`,
    );
  }
  if (label.text !== clip.text) {
    problems.push(`the text is not the text of label ${source.index}: ${JSON.stringify(label.text)}`);
  }
  return problems;
}

async function clipProblems(clip: SpeechClip, cache: FileCache): Promise<string[]> {
  const problems: string[] = [];
  const wav = await cache.wav(clip.wav);
  if (!wav.ok) {
    problems.push(wav.problem);
  } else {
    const segment = segmentProblem(clip.wav, wav.value, clip.segment);
    if (segment !== null) {
      problems.push(segment);
    }
  }
  const { source } = clip;
  problems.push(
    ...(source.kind === "bench"
      ? await benchSourceProblems(clip, source, cache)
      : await audacitySourceProblems(clip, source, cache)),
  );
  problems.push(...textProblems(clip.text, clip.orderId));
  return problems;
}

async function noiseProblems(noise: SpeechNoiseSource, cache: FileCache): Promise<string[]> {
  if (noise.kind === "white") {
    return [];
  }
  const wav = await cache.wav(noise.wav);
  if (!wav.ok) {
    return [wav.problem];
  }
  const segment = segmentProblem(noise.wav, wav.value, noise.segment);
  if (segment !== null) {
    return [segment];
  }
  if (meanPower(int16ToFloat32(cutSegment(wav.value, noise.segment))) <= 0) {
    return ["the noise segment has zero power"];
  }
  return [];
}

function roundTripProblems(entry: SpeechRoundTripEntry): string[] {
  const problems = textProblems(entry.text, entry.orderId);
  const tokens = normalizeTranscript(entry.text);
  for (const id of entry.knownIds) {
    if (!tokens.includes(id)) {
      problems.push(`knownIds has "${id}", but the text does not have it`);
    }
  }
  if (entry.orderId !== null && !entry.knownIds.includes(entry.orderId)) {
    problems.push(`orderId "${entry.orderId}" is not in knownIds`);
  }
  const spoken = buildRoundTripInput(entry);
  if (!sameList(normalizeTranscript(spoken), tokens)) {
    problems.push(`the spoken form ${JSON.stringify(spoken)} does not give the words of the text`);
  }
  return problems;
}

/**
 * Loads the speech set and examines it against the fixture files. No check needs an API key or the network.
 *
 * The function examines all rows before it throws, so one `SpeechSetLoadError` lists all problems,
 * for example `clips[3] (bench-04): the text is not the text of manifest clip 4: "..."`.
 */
export async function loadSpeechSet(
  file: string = DEFAULT_SPEECH_SET_FILE,
  rootDir: string = DEFAULT_SPEECH_ROOT_DIR,
): Promise<LoadedSpeechSet> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new SpeechSetLoadError([`${file}: cannot read the file as JSON (${errorText(err)})`]);
  }
  const parsed = parseSpeechSet(json);
  if (!parsed.ok) {
    throw new SpeechSetLoadError(parsed.issues);
  }

  const { set } = parsed;
  const cache = new FileCache(rootDir, set.sampleRate);
  const problems: string[] = [];
  const add = (where: string, lines: readonly string[]): void => {
    problems.push(...lines.map((line) => `${where}: ${line}`));
  };

  for (const [index, noise] of set.noise.entries()) {
    add(`noise[${index}] (${noise.id})`, await noiseProblems(noise, cache));
  }
  for (const [index, clip] of set.clips.entries()) {
    add(`clips[${index}] (${clip.id})`, await clipProblems(clip, cache));
  }
  for (const [index, entry] of set.roundTrip.entries()) {
    add(`roundTrip[${index}] (${entry.id})`, roundTripProblems(entry));
  }

  if (problems.length > 0) {
    throw new SpeechSetLoadError(problems);
  }
  return { set, file, rootDir };
}

async function readSegmentSamples(
  loaded: LoadedSpeechSet,
  wavPath: string,
  segment: SpeechClipSegment | undefined,
): Promise<Float32Array> {
  const wav = await readPcmWav(loaded.rootDir, wavPath, loaded.set.sampleRate);
  if (!wav.ok) {
    throw new Error(wav.problem);
  }
  return int16ToFloat32(cutSegment(wav.value, segment));
}

/** The samples of a clip (its segment, or the full file), as Float32 in [-1, 1). */
export function readSpeechClipSamples(loaded: LoadedSpeechSet, clip: SpeechClip): Promise<Float32Array> {
  return readSegmentSamples(loaded, clip.wav, clip.segment);
}

/** The samples of a noise source: `SPEECH_WHITE_NOISE_MS` of seeded white noise, or the segment of a noise file. */
export async function readSpeechNoiseSamples(loaded: LoadedSpeechSet, noise: SpeechNoiseSource): Promise<Float32Array> {
  if (noise.kind === "white") {
    return generateWhiteNoise(msToSample(SPEECH_WHITE_NOISE_MS, loaded.set.sampleRate), noise.seed);
  }
  return readSegmentSamples(loaded, noise.wav, noise.segment);
}
