// Locked contract test of run 20261224-0232-speech, subtask S3. The verifier wrote it before the code.
// Do not change this file. It tests the rules R-1 to R-9 of the plan and the helper makeTempSpeechSet.
// The fake clients implement ClipTranscriber and TextSynthesizer. No test opens a network connection.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type ClipTranscriber, resample24kTo16k, type TextSynthesizer } from "./round-trip.js";
import { scoreTranscript } from "./score.js";
import {
  buildSpeechItems,
  formatSpeechPlan,
  planSpeechRun,
  recordSpeechRun,
  replaySpeechRun,
  type SpeechItem,
  type SpeechRunTarget,
  summarizeSpeechReplay,
} from "./speech-run.js";
import { loadSpeechSet } from "./speech-set-loader.js";
import { makeTempSpeechSet } from "./testing.js";
import { emptyTranscriptCache, findTranscript, type TranscriptCache, transcriptKey } from "./transcript-cache.js";

const TARGET: SpeechRunTarget = { stt: { provider: "fake-stt", model: "m1" }, tts: { provider: "fake-tts", model: "v1" } };
const NOW = "2026-12-24T02:32:00.000Z";
const TEXTS = ["Check order 1042.", "What time is it?", "Thanks.", "Check order 1 0 4 2", "What time is", "", "Order 1043 is here"];
const SMALL_SEQUENCE = [
  "clean / bench-01",
  "clean / human-1",
  "clean / human-2",
  "white-10db / bench-01",
  "white-10db / human-1",
  "white-10db / human-2",
  "tts-round-trip / rt-1",
];

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

/** Gives the scripted texts in sequence. Call `failAt` (from 1) rejects with `failure`. */
class ScriptedTranscriber implements ClipTranscriber {
  readonly name = "fake-stt";
  readonly calls: Int16Array[] = [];
  readonly #texts: readonly string[];
  readonly #failAt: number;
  readonly #failure: Error;

  constructor(texts: readonly string[], failAt = 0, failure: Error = new Error("unused")) {
    this.#texts = texts;
    this.#failAt = failAt;
    this.#failure = failure;
  }

  async transcribe(samples16k: Int16Array, signal: AbortSignal): Promise<string> {
    this.calls.push(samples16k);
    if (signal.aborted) {
      throw abortError();
    }
    if (this.calls.length === this.#failAt) {
      throw this.#failure;
    }
    return this.#texts[this.calls.length - 1] ?? "";
  }
}

/** Gives 2400 samples (100 ms at 24 kHz) of a 440 Hz tone for each text. */
class ToneSynthesizer implements TextSynthesizer {
  readonly name = "fake-tts";
  readonly texts: string[] = [];
  readonly outputs: Int16Array[] = [];

  async synthesize(text: string, signal: AbortSignal): Promise<Int16Array> {
    this.texts.push(text);
    if (signal.aborted) {
      throw abortError();
    }
    const out = new Int16Array(2400);
    for (let i = 0; i < out.length; i += 1) {
      out[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 24000));
    }
    this.outputs.push(out);
    return out;
  }
}

async function smallItems(
  change?: (set: Record<string, unknown>) => void,
  target: SpeechRunTarget = TARGET,
): Promise<SpeechItem[]> {
  const temp = await makeTempSpeechSet(change);
  try {
    return await buildSpeechItems(await loadSpeechSet(temp.file, temp.root), target);
  } finally {
    await temp.cleanup();
  }
}

async function fullCache(items: readonly SpeechItem[]): Promise<TranscriptCache> {
  const result = await recordSpeechRun({
    items,
    cache: emptyTranscriptCache("fake-stt", "m1"),
    transcriber: new ScriptedTranscriber(TEXTS),
    synthesizer: new ToneSynthesizer(),
    signal: new AbortController().signal,
    now: () => NOW,
  });
  return result.cache;
}

const keysOf = (items: readonly SpeechItem[]): string[] => items.map((item) => transcriptKey(item.request));
const where = (item: { readonly conditionId: string; readonly itemId: string }): string => `${item.conditionId} / ${item.itemId}`;

describe("speech run (contract)", () => {
  it("contract: makeTempSpeechSet makes a set that loads, and cleanup deletes the folder", async () => {
    const temp = await makeTempSpeechSet();
    expect(existsSync(temp.file)).toBe(true);
    const loaded = await loadSpeechSet(temp.file, temp.root);
    expect(loaded.set.clips.map((clip) => clip.id)).toEqual(["bench-01", "human-1", "human-2"]);
    expect(loaded.set.roundTrip.map((row) => row.id)).toEqual(["rt-1"]);
    await temp.cleanup();
    expect(existsSync(temp.root)).toBe(false);
  });

  it("contract: builds the items of the small set in the sequence of the run", async () => {
    const items = await smallItems();
    expect(items.map(where)).toEqual(SMALL_SEQUENCE);
    const clips = items.filter((item) => item.kind === "clip");
    expect(clips.map((item) => item.audioMs)).toEqual([1500, 1300, 1000, 1500, 1300, 1000]);
    const roundTrip = items.find((item) => item.kind === "round-trip");
    expect(roundTrip?.kind === "round-trip" ? roundTrip.ttsInput : null).toBe("Order 1 0 4 2 is here.");
    expect(roundTrip?.speaker).toBe("tts");
    expect(roundTrip?.label).toEqual({ text: "Order 1042 is here.", orderId: "1042" });
    expect(items[0]?.request.input).toEqual({
      kind: "clip",
      audioSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(roundTrip?.request.input).toEqual({ kind: "tts", provider: "fake-tts", model: "v1", text: "Order 1 0 4 2 is here." });
    expect(new Set(keysOf(items)).size).toBe(7);
  });

  it("contract: changes the key of an item only when its rendered audio or its target changes", async () => {
    const base = keysOf(await smallItems());

    const padded = keysOf(
      await smallItems((set) => {
        set.padMs = 300;
      }),
    );
    padded.slice(0, 6).forEach((key, index) => expect(key).not.toBe(base[index]));
    expect(padded[6]).toBe(base[6]);

    const reseeded = keysOf(
      await smallItems((set) => {
        const noise = set.noise as { seed: number }[];
        for (const source of noise) {
          source.seed = 8;
        }
      }),
    );
    reseeded.slice(0, 3).forEach((key, index) => expect(key).toBe(base[index]));
    reseeded.slice(3, 6).forEach((key, index) => expect(key).not.toBe(base[index + 3]));
    expect(reseeded[6]).toBe(base[6]);

    const otherStt = keysOf(await smallItems(undefined, { ...TARGET, stt: { provider: "fake-stt", model: "m2" } }));
    otherStt.forEach((key, index) => expect(key).not.toBe(base[index]));

    const otherTts = keysOf(await smallItems(undefined, { ...TARGET, tts: { provider: "fake-tts", model: "v2" } }));
    otherTts.slice(0, 6).forEach((key, index) => expect(key).toBe(base[index]));
    expect(otherTts[6]).not.toBe(base[6]);
  });

  it("contract: plans only the items that are not in the cache, and formats the plan", async () => {
    const items = await smallItems();
    const plan = planSpeechRun(items, null);
    expect(plan).toEqual({
      items: 7,
      cached: 0,
      transcriptions: 7,
      clipTranscriptions: 6,
      roundTripTranscriptions: 1,
      audioMs: 7600,
      ttsCharacters: 22,
    });
    expect(planSpeechRun(items, emptyTranscriptCache("fake-stt", "m1"))).toEqual(plan);
    expect(formatSpeechPlan(plan, TARGET)).toBe(
      [
        "Plan of the live run (STT fake-stt m1, TTS fake-tts v1):",
        "- Transcriptions: 7 (6 clips, 1 round-trip rows). In the cache: 0 of 7.",
        "- Audio of the clips: 0.13 min.",
        "- TTS requests: 1. TTS characters: 22.",
        "- The audio of the round trip comes from the TTS. Its length is not known before the run.",
      ].join("\n"),
    );

    const cache = await fullCache(items);
    expect(planSpeechRun(items, cache)).toEqual({
      items: 7,
      cached: 7,
      transcriptions: 0,
      clipTranscriptions: 0,
      roundTripTranscriptions: 0,
      audioMs: 0,
      ttsCharacters: 0,
    });
  });

  it(
    "contract: plans the real speech set with an empty cache",
    async () => {
      const target: SpeechRunTarget = {
        stt: { provider: "deepgram", model: "nova-3" },
        tts: { provider: "deepgram", model: "aura-2-phoebe-en" },
      };
      const items = await buildSpeechItems(await loadSpeechSet(), target);
      expect(items.length).toBe(196);
      const clips = items.filter((item) => item.kind === "clip");
      expect(clips.length).toBe(189);
      expect(items.filter((item) => item.kind === "round-trip").length).toBe(7);
      const hashes = clips.map((item) => (item.request.input.kind === "clip" ? item.request.input.audioSha256 : ""));
      expect(new Set(hashes).size).toBe(189);

      const plan = planSpeechRun(items, null);
      expect(plan.transcriptions).toBe(196);
      expect(plan.clipTranscriptions).toBe(189);
      expect(plan.roundTripTranscriptions).toBe(7);
      expect(plan.audioMs).toBe(604526.125);
      expect(plan.ttsCharacters).toBe(495);
      expect(formatSpeechPlan(plan, target).split("\n")).toContain("- Audio of the clips: 10.08 min.");
    },
    120_000,
  );

  it("contract: records one transcript for each item that is not in the cache, and sends the TTS audio at 16 kHz", async () => {
    const items = await smallItems();
    const transcriber = new ScriptedTranscriber(TEXTS);
    const synthesizer = new ToneSynthesizer();
    const seen: string[] = [];
    const result = await recordSpeechRun({
      items,
      cache: emptyTranscriptCache("fake-stt", "m1"),
      transcriber,
      synthesizer,
      signal: new AbortController().signal,
      now: () => NOW,
      onEntry: (cache, item) => {
        expect(findTranscript(cache, item.request).status).toBe("hit");
        seen.push(where(item));
      },
    });

    expect(result.recorded).toBe(7);
    expect(seen).toEqual(SMALL_SEQUENCE);
    expect(transcriber.calls.length).toBe(7);
    items.forEach((item, index) => {
      if (item.kind === "clip") {
        expect(transcriber.calls[index]).toEqual(item.samples16k);
      }
    });
    expect(synthesizer.texts).toEqual(["Order 1 0 4 2 is here."]);
    const ttsAudio = synthesizer.outputs[0] ?? new Int16Array(0);
    const sttInput = resample24kTo16k(ttsAudio);
    expect(transcriber.calls[6]).toEqual(sttInput);

    items.forEach((item, index) => {
      const lookup = findTranscript(result.cache, item.request);
      expect(lookup.status).toBe("hit");
      if (lookup.status === "hit") {
        expect(lookup.entry.recordedAt).toBe(NOW);
        expect(lookup.entry.transcript).toBe(TEXTS[index]);
        expect(lookup.entry.audioMs).toBe(item.kind === "clip" ? item.audioMs : (sttInput.length * 1000) / 16000);
      }
    });

    const again = new ScriptedTranscriber(TEXTS);
    const againSynthesizer = new ToneSynthesizer();
    const second = await recordSpeechRun({
      items,
      cache: result.cache,
      transcriber: again,
      synthesizer: againSynthesizer,
      signal: new AbortController().signal,
      now: () => NOW,
    });
    expect(second.recorded).toBe(0);
    expect(again.calls.length).toBe(0);
    expect(againSynthesizer.texts.length).toBe(0);
  });

  it("contract: stops after the limit, at the first client error, and before each call after an abort", async () => {
    const items = await smallItems();
    const options = { items, cache: emptyTranscriptCache("fake-stt", "m1"), now: () => NOW };

    const limited = new ScriptedTranscriber(TEXTS);
    const limitedResult = await recordSpeechRun({
      ...options,
      transcriber: limited,
      synthesizer: new ToneSynthesizer(),
      signal: new AbortController().signal,
      limit: 2,
    });
    expect(limitedResult.recorded).toBe(2);
    expect(limited.calls.length).toBe(2);
    expect(limitedResult.cache.entries.length).toBe(2);

    const failure = new Error("STT failed at call 3");
    const failing = new ScriptedTranscriber(TEXTS, 3, failure);
    const failingSynthesizer = new ToneSynthesizer();
    let entries = 0;
    const failed = await recordSpeechRun({
      ...options,
      transcriber: failing,
      synthesizer: failingSynthesizer,
      signal: new AbortController().signal,
      onEntry: () => {
        entries += 1;
      },
    }).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(failed).toBe(failure);
    expect(entries).toBe(2);
    expect(failing.calls.length).toBe(3);
    expect(failingSynthesizer.texts.length).toBe(0);

    const controller = new AbortController();
    controller.abort();
    const aborted = new ScriptedTranscriber(TEXTS);
    const abortedSynthesizer = new ToneSynthesizer();
    const abortResult = await recordSpeechRun({
      ...options,
      transcriber: aborted,
      synthesizer: abortedSynthesizer,
      signal: controller.signal,
    }).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect((abortResult as { name?: unknown } | null)?.name).toBe("AbortError");
    expect(aborted.calls.length).toBe(0);
    expect(abortedSynthesizer.texts.length).toBe(0);
  });

  it("contract: gives no row for an absent or out-of-date entry, and a row with the score for a hit", async () => {
    const items = await smallItems();
    const empty = replaySpeechRun(items, null);
    expect(empty.rows).toEqual([]);
    expect(empty.misses).toEqual(items.map((item) => ({ itemId: item.itemId, conditionId: item.conditionId, reason: "absent" })));

    const cache = await fullCache(items);
    const full = replaySpeechRun(items, cache);
    expect(full.misses).toEqual([]);
    expect(full.rows).toEqual(
      items.map((item, index) => ({
        itemId: item.itemId,
        conditionId: item.conditionId,
        speaker: item.speaker,
        score: scoreTranscript(item.label, TEXTS[index] ?? ""),
      })),
    );

    const padded = await smallItems((set) => {
      set.padMs = 300;
    });
    const stale = replaySpeechRun(padded, cache);
    expect(stale.misses.length).toBe(6);
    expect(stale.misses.every((miss) => miss.reason === "out_of_date")).toBe(true);
    expect(stale.misses.map(where)).toEqual(SMALL_SEQUENCE.slice(0, 6));
    expect(stale.rows.map((row) => row.itemId)).toEqual(["rt-1"]);
  });

  it("contract: gives no summary for a condition that is not complete", async () => {
    const items = await smallItems();
    const cache = await fullCache(items);
    const full = summarizeSpeechReplay(items, replaySpeechRun(items, cache));
    expect(full.map((result) => result.id)).toEqual(["clean", "white-10db", "tts-round-trip"]);
    expect(full.map((result) => result.expected)).toEqual([3, 3, 1]);
    expect(full.map((result) => result.cached)).toEqual([3, 3, 1]);
    full.forEach((result) => expect(result.summary).not.toBeNull());

    const partial: TranscriptCache = {
      ...cache,
      entries: cache.entries.filter((entry) => !(entry.conditionId === "white-10db" && entry.itemId === "human-1")),
    };
    const results = summarizeSpeechReplay(items, replaySpeechRun(items, partial));
    expect(results.map((result) => result.id)).toEqual(["clean", "white-10db", "tts-round-trip"]);
    expect(results[1]).toEqual({ id: "white-10db", expected: 3, cached: 2, summary: null });
    expect(results[0]).toEqual(full[0]);
    expect(results[2]).toEqual(full[2]);
  });
});
