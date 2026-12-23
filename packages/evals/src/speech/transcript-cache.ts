import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { canonicalJson } from "../canonical-json.js";
import { formatIssuePath } from "../scenario.js";

/** The version of the transcript cache format. It is a part of each key. */
export const TRANSCRIPT_CACHE_VERSION = 1;

/** The absolute path of packages/evals/speech/transcripts. */
export const DEFAULT_TRANSCRIPT_CACHE_DIR: string = fileURLToPath(new URL("../../speech/transcripts", import.meta.url));

/** What the STT input is made from. */
export type TranscriptInput =
  | { readonly kind: "clip"; readonly audioSha256: string }
  | { readonly kind: "tts"; readonly provider: string; readonly model: string; readonly text: string };

/** One STT call: an item, a condition, an STT provider and model, and the source of the audio. */
export interface TranscriptRequest {
  /** The id of a clip or of a round-trip row. */
  readonly itemId: string;
  /** For example `clean`, `white-10db` or `tts-round-trip`. */
  readonly conditionId: string;
  /** The STT provider, for example `deepgram`. */
  readonly provider: string;
  /** The STT model, for example `nova-3`. */
  readonly model: string;
  readonly input: TranscriptInput;
}

export interface TranscriptEntry {
  /** `transcriptKey` of the request, with the provider and the model of the cache. */
  readonly key: string;
  readonly itemId: string;
  readonly conditionId: string;
  readonly input: TranscriptInput;
  /** The text that the STT gave. It can be empty. */
  readonly transcript: string;
  /** The length of the STT input, in milliseconds. */
  readonly audioMs: number;
  /** The time of the STT call, as an ISO date and time with an offset. */
  readonly recordedAt: string;
}

/** The transcripts of one STT provider and one STT model. */
export interface TranscriptCache {
  readonly version: 1;
  readonly provider: string;
  readonly model: string;
  readonly entries: readonly TranscriptEntry[];
}

export type TranscriptLookup =
  | { readonly status: "hit"; readonly entry: TranscriptEntry }
  | { readonly status: "absent" }
  | { readonly status: "out_of_date"; readonly entry: TranscriptEntry };

export type TranscriptCacheParseResult =
  | { readonly ok: true; readonly cache: TranscriptCache }
  | { readonly ok: false; readonly issues: readonly string[] };

/** Thrown when a transcript cache file is not valid. `problems` has one line for each problem. */
export class TranscriptCacheError extends Error {
  readonly file: string;
  readonly problems: readonly string[];

  constructor(file: string, problems: readonly string[]) {
    super(
      `Transcript cache problems in ${file} (${problems.length}):\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
    this.name = "TranscriptCacheError";
    this.file = file;
    this.problems = problems;
  }
}

/** The pattern of a provider name and of a model name. Both are parts of the cache file name. */
const NAME_FORMAT = /^[a-z0-9][a-z0-9.-]*$/;

/** A SHA-256 hash as lower-case hexadecimal text. */
const SHA256_FORMAT = /^[0-9a-f]{64}$/;

/** The SHA-256 of the samples as PCM16LE bytes, as 64 lower-case hexadecimal characters. */
export function sha256OfPcm16(samples: Int16Array): string {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => {
    bytes.writeInt16LE(sample, index * 2);
  });
  return createHash("sha256").update(bytes).digest("hex");
}

/** A copy of an input with only its contract fields, in a fixed sequence. */
function normalizeInput(input: TranscriptInput): TranscriptInput {
  return input.kind === "clip"
    ? { kind: "clip", audioSha256: input.audioSha256 }
    : { kind: "tts", provider: input.provider, model: input.model, text: input.text };
}

/**
 * The key of a request: the SHA-256 (64 lower-case hexadecimal characters) of the canonical JSON
 * of the cache version, the item, the condition, the STT provider and model, and the input. The
 * sequence of the keys in an object has no effect.
 */
export function transcriptKey(request: TranscriptRequest): string {
  const payload = {
    version: TRANSCRIPT_CACHE_VERSION,
    itemId: request.itemId,
    conditionId: request.conditionId,
    provider: request.provider,
    model: request.model,
    input: normalizeInput(request.input),
  };
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

export function emptyTranscriptCache(provider: string, model: string): TranscriptCache {
  return { version: TRANSCRIPT_CACHE_VERSION, provider, model, entries: [] };
}

function sameSlot(entry: { readonly itemId: string; readonly conditionId: string }, request: TranscriptRequest): boolean {
  return entry.itemId === request.itemId && entry.conditionId === request.conditionId;
}

/**
 * Finds the entry of the item and the condition of the request. The result is `hit` if the key
 * of the entry is the key of the request, and `out_of_date` if not (for example, the rendered
 * audio changed).
 */
export function findTranscript(cache: TranscriptCache, request: TranscriptRequest): TranscriptLookup {
  const entry = cache.entries.find((candidate) => sameSlot(candidate, request));
  if (entry === undefined) {
    return { status: "absent" };
  }
  return entry.key === transcriptKey(request) ? { status: "hit", entry } : { status: "out_of_date", entry };
}

function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function compareEntries(a: TranscriptEntry, b: TranscriptEntry): number {
  return compareText(a.itemId, b.itemId) || compareText(a.conditionId, b.conditionId);
}

/**
 * Gives a new cache with the transcript of the request. The new entry replaces the entry of the
 * same item and condition. The entries are in the sequence of `itemId`, then `conditionId`. The
 * input cache does not change. Throws an `Error` if the STT provider or model of the request is
 * not that of the cache.
 */
export function putTranscript(
  cache: TranscriptCache,
  request: TranscriptRequest,
  result: { readonly transcript: string; readonly audioMs: number; readonly recordedAt: string },
): TranscriptCache {
  if (request.provider !== cache.provider || request.model !== cache.model) {
    throw new Error(
      `The request is for ${request.provider}/${request.model}, but the cache is for ${cache.provider}/${cache.model}`,
    );
  }
  const entry: TranscriptEntry = {
    key: transcriptKey(request),
    itemId: request.itemId,
    conditionId: request.conditionId,
    input: normalizeInput(request.input),
    transcript: result.transcript,
    audioMs: result.audioMs,
    recordedAt: result.recordedAt,
  };
  const entries = [...cache.entries.filter((candidate) => !sameSlot(candidate, request)), entry].sort(compareEntries);
  return { version: cache.version, provider: cache.provider, model: cache.model, entries };
}

const NonEmptyText = z.string().min(1);
const Sha256Text = z.string().regex(SHA256_FORMAT, "The value must be 64 lower-case hexadecimal characters");
const NameText = z.string().regex(NAME_FORMAT, `The value must agree with ${NAME_FORMAT.source}`);

const TranscriptInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("clip"), audioSha256: Sha256Text }).strict(),
  z.object({ kind: z.literal("tts"), provider: NonEmptyText, model: NonEmptyText, text: NonEmptyText }).strict(),
]);

const TranscriptEntrySchema = z
  .object({
    key: Sha256Text,
    itemId: NonEmptyText,
    conditionId: NonEmptyText,
    input: TranscriptInputSchema,
    transcript: z.string(),
    audioMs: z.number().positive(),
    recordedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

const TranscriptCacheSchema = z
  .object({
    version: z.literal(TRANSCRIPT_CACHE_VERSION),
    provider: NameText,
    model: NameText,
    entries: z.array(TranscriptEntrySchema),
  })
  .strict()
  .superRefine((cache, ctx) => {
    const seen = new Map<string, number>();
    cache.entries.forEach((entry, index) => {
      const expected = transcriptKey({
        itemId: entry.itemId,
        conditionId: entry.conditionId,
        provider: cache.provider,
        model: cache.model,
        input: entry.input,
      });
      if (entry.key !== expected) {
        ctx.addIssue({
          code: "custom",
          path: ["entries", index, "key"],
          message: "The key does not agree with the fields of the entry. Get the transcript again",
        });
      }
      const slot = canonicalJson([entry.itemId, entry.conditionId]);
      const first = seen.get(slot);
      if (first === undefined) {
        seen.set(slot, index);
      } else {
        ctx.addIssue({
          code: "custom",
          path: ["entries", index],
          message: `The entry has the same itemId and conditionId as entries[${first}]`,
        });
      }
    });
  });

/**
 * Validates one transcript cache. Each issue is one line: the path of the bad value, then the
 * message, for example `entries[0].key: The key does not agree with the fields of the entry. ...`.
 */
export function parseTranscriptCache(input: unknown): TranscriptCacheParseResult {
  const result = TranscriptCacheSchema.safeParse(input);
  if (result.success) {
    const data = result.data;
    const cache: TranscriptCache = {
      version: data.version,
      provider: data.provider,
      model: data.model,
      entries: data.entries.map((entry) => ({
        key: entry.key,
        itemId: entry.itemId,
        conditionId: entry.conditionId,
        input: normalizeInput(entry.input),
        transcript: entry.transcript,
        audioMs: entry.audioMs,
        recordedAt: entry.recordedAt,
      })),
    };
    return { ok: true, cache };
  }
  return {
    ok: false,
    issues: result.error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`),
  };
}

function entryLine(entry: TranscriptEntry): string {
  return JSON.stringify({
    key: entry.key,
    itemId: entry.itemId,
    conditionId: entry.conditionId,
    input: normalizeInput(entry.input),
    transcript: entry.transcript,
    audioMs: entry.audioMs,
    recordedAt: entry.recordedAt,
  });
}

/**
 * Writes a cache as JSON text that ends with one line feed. Each entry is on one line, so a
 * `git diff` of two caches shows the changed transcripts.
 */
export function serializeTranscriptCache(cache: TranscriptCache): string {
  const lines: string[] = [
    "{",
    `  "version": ${JSON.stringify(cache.version)},`,
    `  "provider": ${JSON.stringify(cache.provider)},`,
    `  "model": ${JSON.stringify(cache.model)},`,
  ];
  if (cache.entries.length === 0) {
    lines.push('  "entries": []');
  } else {
    lines.push('  "entries": [');
    cache.entries.forEach((entry, index) => {
      lines.push(`    ${entryLine(entry)}${index === cache.entries.length - 1 ? "" : ","}`);
    });
    lines.push("  ]");
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

/**
 * Gives the path of the cache file of one STT provider and model:
 * `<cacheDir>/<provider>--<model>.json`. Throws `RangeError` if a name does not agree with the
 * name pattern.
 */
export function transcriptCacheFile(
  provider: string,
  model: string,
  cacheDir: string = DEFAULT_TRANSCRIPT_CACHE_DIR,
): string {
  for (const [label, name] of [
    ["provider", provider],
    ["model", model],
  ] as const) {
    if (!NAME_FORMAT.test(name)) {
      throw new RangeError(`The ${label} "${name}" must agree with ${NAME_FORMAT.source}`);
    }
  }
  return path.join(cacheDir, `${provider}--${model}.json`);
}

function fileNameProblem(file: string, cache: TranscriptCache): string | null {
  const expected = `${cache.provider}--${cache.model}.json`;
  if (path.basename(file) === expected) {
    return null;
  }
  return `the file name must be "${expected}", because the provider is "${cache.provider}" and the model is "${cache.model}"`;
}

function isFileNotFound(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Reads one cache file. Gives `null` if the file does not exist. Throws `TranscriptCacheError` if
 * the text is not JSON, if the cache is not valid, or if the file name is not
 * `<provider>--<model>.json` of its content.
 */
export async function readTranscriptCache(file: string): Promise<TranscriptCache | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isFileNotFound(err)) {
      return null;
    }
    throw err;
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new TranscriptCacheError(file, [`not valid JSON (${err instanceof Error ? err.message : String(err)})`]);
  }

  const result = parseTranscriptCache(json);
  if (!result.ok) {
    throw new TranscriptCacheError(file, result.issues);
  }
  const problem = fileNameProblem(file, result.cache);
  if (problem !== null) {
    throw new TranscriptCacheError(file, [problem]);
  }
  return result.cache;
}

/**
 * Writes one cache file, and makes its directory if necessary. Throws `TranscriptCacheError` and
 * writes no file if the cache is not valid, or if the file name is not `<provider>--<model>.json`.
 */
export async function writeTranscriptCache(file: string, cache: TranscriptCache): Promise<void> {
  const text = serializeTranscriptCache(cache);
  const result = parseTranscriptCache(JSON.parse(text));
  if (!result.ok) {
    throw new TranscriptCacheError(file, result.issues);
  }
  const problem = fileNameProblem(file, result.cache);
  if (problem !== null) {
    throw new TranscriptCacheError(file, [problem]);
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
}
