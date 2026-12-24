import { listSpeechConditions, renderSpeechClip } from "./conditions.js";
import { buildRoundTripInput, type ClipTranscriber, resample24kTo16k, type TextSynthesizer } from "./round-trip.js";
import {
  SPEECH_ROUND_TRIP_CONDITION_ID,
  SPEECH_ROUND_TRIP_SPEAKER,
  scoreTranscript,
  type SpeechGroupSummary,
  type SpeechResultRow,
  summarizeSpeechResults,
} from "./score.js";
import { type LoadedSpeechSet, readSpeechClipSamples, readSpeechNoiseSamples } from "./speech-set-loader.js";
import {
  findTranscript,
  putTranscript,
  sha256OfPcm16,
  type TranscriptCache,
  type TranscriptRequest,
} from "./transcript-cache.js";

/** One provider and one model, for example `deepgram` and `nova-3`. */
export interface SpeechProviderRef {
  readonly provider: string;
  readonly model: string;
}

/** The STT and the TTS of a speech run. */
export interface SpeechRunTarget {
  readonly stt: SpeechProviderRef;
  readonly tts: SpeechProviderRef;
}

interface SpeechItemBase {
  /** The id of the clip or of the round-trip row. */
  readonly itemId: string;
  /** A condition id, or `SPEECH_ROUND_TRIP_CONDITION_ID`. */
  readonly conditionId: string;
  /** `human`, `synthetic`, or `SPEECH_ROUND_TRIP_SPEAKER`. */
  readonly speaker: string;
  /** The reference text and the expected order ID. */
  readonly label: { readonly text: string; readonly orderId: string | null };
  /** The STT call of the item. Its key is the cache key. */
  readonly request: TranscriptRequest;
}

/** One clip in one condition. `samples16k` is the rendered STT input (mono PCM16, 16 kHz). */
export interface SpeechClipItem extends SpeechItemBase {
  readonly kind: "clip";
  readonly samples16k: Int16Array;
  /** The length of `samples16k`, in milliseconds. */
  readonly audioMs: number;
}

/** One round-trip row. The TTS gets `ttsInput`, and the STT gets the TTS audio at 16 kHz. */
export interface SpeechRoundTripItem extends SpeechItemBase {
  readonly kind: "round-trip";
  readonly ttsInput: string;
}

/** One transcript that the speech set needs. */
export type SpeechItem = SpeechClipItem | SpeechRoundTripItem;

/**
 * Makes the items of a speech run: for each condition, each clip in the sequence of the file. Then
 * each round-trip row in the sequence of the file. The function reads each clip file and each noise
 * source one time.
 */
export async function buildSpeechItems(loaded: LoadedSpeechSet, target: SpeechRunTarget): Promise<SpeechItem[]> {
  const { set } = loaded;
  const options = { sampleRate: set.sampleRate, padMs: set.padMs };

  const speech = new Map<string, Float32Array>();
  for (const clip of set.clips) {
    speech.set(clip.id, await readSpeechClipSamples(loaded, clip));
  }
  const noise = new Map<string, Float32Array>();
  for (const source of set.noise) {
    noise.set(source.id, await readSpeechNoiseSamples(loaded, source));
  }

  const items: SpeechItem[] = [];
  for (const condition of listSpeechConditions(set)) {
    let noiseSamples: Float32Array | null = null;
    if (condition.noiseId !== null) {
      noiseSamples = noise.get(condition.noiseId) ?? null;
      if (noiseSamples === null) {
        throw new Error(`The condition ${condition.id} needs the noise source ${condition.noiseId}, but the set has none.`);
      }
    }
    for (const clip of set.clips) {
      const clipSpeech = speech.get(clip.id);
      if (clipSpeech === undefined) {
        throw new Error(`The samples of clip ${clip.id} are not available.`);
      }
      const samples16k = renderSpeechClip(clipSpeech, condition, noiseSamples, options);
      items.push({
        kind: "clip",
        itemId: clip.id,
        conditionId: condition.id,
        speaker: clip.speaker,
        label: { text: clip.text, orderId: clip.orderId },
        request: {
          itemId: clip.id,
          conditionId: condition.id,
          provider: target.stt.provider,
          model: target.stt.model,
          input: { kind: "clip", audioSha256: sha256OfPcm16(samples16k) },
        },
        samples16k,
        audioMs: (samples16k.length * 1000) / set.sampleRate,
      });
    }
  }

  for (const row of set.roundTrip) {
    const ttsInput = buildRoundTripInput(row);
    items.push({
      kind: "round-trip",
      itemId: row.id,
      conditionId: SPEECH_ROUND_TRIP_CONDITION_ID,
      speaker: SPEECH_ROUND_TRIP_SPEAKER,
      label: { text: row.text, orderId: row.orderId },
      request: {
        itemId: row.id,
        conditionId: SPEECH_ROUND_TRIP_CONDITION_ID,
        provider: target.stt.provider,
        model: target.stt.model,
        input: { kind: "tts", provider: target.tts.provider, model: target.tts.model, text: ttsInput },
      },
      ttsInput,
    });
  }
  return items;
}

/** The numbers of a live run: the transcriptions that the cache does not have. */
export interface SpeechRunPlan {
  readonly items: number;
  readonly cached: number;
  readonly transcriptions: number;
  readonly clipTranscriptions: number;
  readonly roundTripTranscriptions: number;
  /** The audio of the clip items that are not cached, in milliseconds. */
  readonly audioMs: number;
  /** The characters of the TTS input of the round-trip items that are not cached. */
  readonly ttsCharacters: number;
}

function isHit(cache: TranscriptCache | null, item: SpeechItem): boolean {
  return cache !== null && findTranscript(cache, item.request).status === "hit";
}

/** Counts the items, the cache hits, and the work of a live run. A `null` cache has no hit. */
export function planSpeechRun(items: readonly SpeechItem[], cache: TranscriptCache | null): SpeechRunPlan {
  let cached = 0;
  let clipTranscriptions = 0;
  let roundTripTranscriptions = 0;
  let audioMs = 0;
  let ttsCharacters = 0;
  for (const item of items) {
    if (isHit(cache, item)) {
      cached += 1;
    } else if (item.kind === "clip") {
      clipTranscriptions += 1;
      audioMs += item.audioMs;
    } else {
      roundTripTranscriptions += 1;
      ttsCharacters += item.ttsInput.length;
    }
  }
  return {
    items: items.length,
    cached,
    transcriptions: items.length - cached,
    clipTranscriptions,
    roundTripTranscriptions,
    audioMs,
    ttsCharacters,
  };
}

/** The plan as 5 lines of text, with no line feed at the end. */
export function formatSpeechPlan(plan: SpeechRunPlan, target: SpeechRunTarget): string {
  return [
    `Plan of the live run (STT ${target.stt.provider} ${target.stt.model}, TTS ${target.tts.provider} ${target.tts.model}):`,
    `- Transcriptions: ${plan.transcriptions} (${plan.clipTranscriptions} clips, ${plan.roundTripTranscriptions} round-trip rows). In the cache: ${plan.cached} of ${plan.items}.`,
    `- Audio of the clips: ${(plan.audioMs / 60000).toFixed(2)} min.`,
    `- TTS requests: ${plan.roundTripTranscriptions}. TTS characters: ${plan.ttsCharacters}.`,
    "- The audio of the round trip comes from the TTS. Its length is not known before the run.",
  ].join("\n");
}

export interface RecordSpeechRunOptions {
  readonly items: readonly SpeechItem[];
  /** The cache of the STT provider and model of the items. */
  readonly cache: TranscriptCache;
  readonly transcriber: ClipTranscriber;
  readonly synthesizer: TextSynthesizer;
  readonly signal: AbortSignal;
  /** The time of a new entry, as an ISO date and time with an offset. */
  readonly now: () => string;
  /** The maximum number of new entries. */
  readonly limit?: number;
  /** Called after each new entry with the new cache, for example to write the cache file. */
  readonly onEntry?: (cache: TranscriptCache, item: SpeechItem) => Promise<void> | void;
}

export interface RecordSpeechRunResult {
  readonly cache: TranscriptCache;
  /** The count of new entries. */
  readonly recorded: number;
}

function stopIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException("The speech run was aborted.", "AbortError");
  }
}

/** Gets the STT input of an item and its transcript. */
async function transcribeItem(
  item: SpeechItem,
  transcriber: ClipTranscriber,
  synthesizer: TextSynthesizer,
  signal: AbortSignal,
): Promise<{ readonly transcript: string; readonly samples16k: Int16Array }> {
  if (item.kind === "clip") {
    return { transcript: await transcriber.transcribe(item.samples16k, signal), samples16k: item.samples16k };
  }
  const samples24k = await synthesizer.synthesize(item.ttsInput, signal);
  const samples16k = resample24kTo16k(samples24k);
  stopIfAborted(signal);
  return { transcript: await transcriber.transcribe(samples16k, signal), samples16k };
}

/**
 * Gets a transcript for each item that is not in the cache, in the sequence of the items, and puts it
 * into the cache. A client error or an abort stops the run: the function rejects and makes no more
 * client call. The entries before the error are given to `onEntry`.
 */
export async function recordSpeechRun(options: RecordSpeechRunOptions): Promise<RecordSpeechRunResult> {
  const { items, transcriber, synthesizer, signal, now, limit, onEntry } = options;
  let cache = options.cache;
  let recorded = 0;
  for (const item of items) {
    if (findTranscript(cache, item.request).status === "hit") {
      continue;
    }
    if (limit !== undefined && recorded >= limit) {
      break;
    }
    stopIfAborted(signal);
    const { transcript, samples16k } = await transcribeItem(item, transcriber, synthesizer, signal);
    cache = putTranscript(cache, item.request, {
      transcript,
      audioMs: (samples16k.length * 1000) / 16000,
      recordedAt: now(),
    });
    recorded += 1;
    await onEntry?.(cache, item);
  }
  return { cache, recorded };
}

/** An item with no usable transcript in the cache. */
export interface SpeechMiss {
  readonly itemId: string;
  readonly conditionId: string;
  readonly reason: "absent" | "out_of_date";
}

export interface SpeechReplayResult {
  readonly rows: readonly SpeechResultRow[];
  readonly misses: readonly SpeechMiss[];
}

/**
 * Scores the transcripts of the cache. An item with a hit gives one row. An item with no entry, or with
 * an entry of a different key, gives one miss and no row. The function makes no client call.
 */
export function replaySpeechRun(items: readonly SpeechItem[], cache: TranscriptCache | null): SpeechReplayResult {
  const rows: SpeechResultRow[] = [];
  const misses: SpeechMiss[] = [];
  for (const item of items) {
    const lookup = cache === null ? ({ status: "absent" } as const) : findTranscript(cache, item.request);
    if (lookup.status === "hit") {
      rows.push({
        itemId: item.itemId,
        conditionId: item.conditionId,
        speaker: item.speaker,
        score: scoreTranscript(item.label, lookup.entry.transcript),
      });
    } else {
      misses.push({ itemId: item.itemId, conditionId: item.conditionId, reason: lookup.status });
    }
  }
  return { rows, misses };
}

/** The result of one condition. `summary` is `null` if the cache does not have all items of the condition. */
export interface SpeechConditionResult {
  readonly id: string;
  readonly expected: number;
  readonly cached: number;
  readonly summary: SpeechGroupSummary | null;
}

/** Gives one result for each condition, in the sequence of the first item of each condition. */
export function summarizeSpeechReplay(items: readonly SpeechItem[], replay: SpeechReplayResult): SpeechConditionResult[] {
  const expected = new Map<string, number>();
  for (const item of items) {
    expected.set(item.conditionId, (expected.get(item.conditionId) ?? 0) + 1);
  }
  return Array.from(expected, ([id, count]) => {
    const rows = replay.rows.filter((row) => row.conditionId === id);
    const summary = rows.length === count ? (summarizeSpeechResults(rows)[0] ?? null) : null;
    return { id, expected: count, cached: rows.length, summary };
  });
}
