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
const NOW = "2026-12-24T03:00:00.000+05:30";

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

/** Gives `heard <n>` for call n (from 1). Call `failAt` rejects with `failure`. */
class FakeTranscriber implements ClipTranscriber {
  readonly name = "fake-stt";
  readonly calls: Int16Array[] = [];
  readonly #failAt: number;
  readonly #failure: Error;

  constructor(failAt = 0, failure: Error = new Error("unused")) {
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
    return `heard ${this.calls.length}`;
  }
}

/** Gives 480 samples (20 ms at 24 kHz) for each character of the text: a ramp, so a resample is visible. */
class FakeSynthesizer implements TextSynthesizer {
  readonly name = "fake-tts";
  readonly texts: string[] = [];
  readonly outputs: Int16Array[] = [];

  async synthesize(text: string, signal: AbortSignal): Promise<Int16Array> {
    this.texts.push(text);
    if (signal.aborted) {
      throw abortError();
    }
    const out = new Int16Array(text.length * 480);
    for (let i = 0; i < out.length; i += 1) {
      out[i] = (i % 200) * 50 - 5000;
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

async function record(items: readonly SpeechItem[]): Promise<TranscriptCache> {
  const result = await recordSpeechRun({
    items,
    cache: emptyTranscriptCache("fake-stt", "m1"),
    transcriber: new FakeTranscriber(),
    synthesizer: new FakeSynthesizer(),
    signal: new AbortController().signal,
    now: () => NOW,
  });
  return result.cache;
}

const where = (item: { readonly conditionId: string; readonly itemId: string }): string => `${item.conditionId}/${item.itemId}`;
const keys = (items: readonly SpeechItem[]): string[] => items.map((item) => transcriptKey(item.request));

describe("buildSpeechItems", () => {
  it("builds the items in the sequence of the run", async () => {
    const items = await smallItems();
    expect(items.map(where)).toEqual([
      "clean/bench-01",
      "clean/human-1",
      "clean/human-2",
      "white-10db/bench-01",
      "white-10db/human-1",
      "white-10db/human-2",
      "tts-round-trip/rt-1",
    ]);
    expect(items.map((item) => item.kind)).toEqual(["clip", "clip", "clip", "clip", "clip", "clip", "round-trip"]);
    expect(items.map((item) => item.speaker)).toEqual([
      "synthetic",
      "human",
      "human",
      "synthetic",
      "human",
      "human",
      "tts",
    ]);

    const clips = items.flatMap((item) => (item.kind === "clip" ? [item] : []));
    expect(clips.map((item) => item.audioMs)).toEqual([1500, 1300, 1000, 1500, 1300, 1000]);
    expect(clips.map((item) => item.samples16k.length)).toEqual([24000, 20800, 16000, 24000, 20800, 16000]);
    // The pads of a clean clip are silence. The pads of a noise clip have noise.
    expect(clips[0]?.samples16k[0]).toBe(0);
    expect(clips[3]?.samples16k.subarray(0, 4000).some((sample) => sample !== 0)).toBe(true);
    expect(clips[0]?.label).toEqual({ text: "Check order 1042", orderId: "1042" });
    expect(clips[1]?.label).toEqual({ text: "What time is it?", orderId: null });
    expect(clips[4]?.request).toMatchObject({
      itemId: "human-1",
      conditionId: "white-10db",
      provider: "fake-stt",
      model: "m1",
      input: { kind: "clip" },
    });

    const roundTrip = items[6];
    expect(roundTrip?.kind).toBe("round-trip");
    expect(roundTrip?.kind === "round-trip" ? roundTrip.ttsInput : null).toBe("Order 1 0 4 2 is here.");
    expect(roundTrip?.label).toEqual({ text: "Order 1042 is here.", orderId: "1042" });
    expect(roundTrip?.request).toEqual({
      itemId: "rt-1",
      conditionId: "tts-round-trip",
      provider: "fake-stt",
      model: "m1",
      input: { kind: "tts", provider: "fake-tts", model: "v1", text: "Order 1 0 4 2 is here." },
    });
  });

  it("changes the key of a clip when the rendered audio changes", async () => {
    const base = keys(await smallItems());
    expect(new Set(base).size).toBe(7);

    // The same set gives the same keys.
    expect(keys(await smallItems())).toEqual(base);

    const padded = keys(
      await smallItems((set) => {
        set.padMs = 300;
      }),
    );
    for (let i = 0; i < 6; i += 1) {
      expect(padded[i]).not.toBe(base[i]);
    }
    expect(padded[6]).toBe(base[6]);

    const reseeded = keys(
      await smallItems((set) => {
        set.noise = [{ id: "white", kind: "white", seed: 8 }];
      }),
    );
    expect(reseeded.slice(0, 3)).toEqual(base.slice(0, 3));
    for (let i = 3; i < 6; i += 1) {
      expect(reseeded[i]).not.toBe(base[i]);
    }
    expect(reseeded[6]).toBe(base[6]);

    const otherStt = keys(await smallItems(undefined, { ...TARGET, stt: { provider: "fake-stt", model: "m2" } }));
    otherStt.forEach((key, index) => expect(key).not.toBe(base[index]));

    const otherTts = keys(await smallItems(undefined, { ...TARGET, tts: { provider: "fake-tts", model: "v2" } }));
    expect(otherTts.slice(0, 6)).toEqual(base.slice(0, 6));
    expect(otherTts[6]).not.toBe(base[6]);
  });
});

describe("planSpeechRun", () => {
  it("plans only the items that are not in the cache", async () => {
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
    expect(formatSpeechPlan(plan, TARGET).split("\n")).toEqual([
      "Plan of the live run (STT fake-stt m1, TTS fake-tts v1):",
      "- Transcriptions: 7 (6 clips, 1 round-trip rows). In the cache: 0 of 7.",
      "- Audio of the clips: 0.13 min.",
      "- TTS requests: 1. TTS characters: 22.",
      "- The audio of the round trip comes from the TTS. Its length is not known before the run.",
    ]);
    expect(formatSpeechPlan(plan, TARGET).endsWith("\n")).toBe(false);

    // A cache with 2 clips of `clean` (1500 ms and 1300 ms) and the round-trip row.
    const full = await record(items);
    const partial: TranscriptCache = {
      ...full,
      entries: full.entries.filter(
        (entry) =>
          (entry.conditionId === "clean" && entry.itemId !== "human-2") || entry.conditionId === "tts-round-trip",
      ),
    };
    expect(planSpeechRun(items, partial)).toEqual({
      items: 7,
      cached: 3,
      transcriptions: 4,
      clipTranscriptions: 4,
      roundTripTranscriptions: 0,
      audioMs: 1000 + 1500 + 1300 + 1000,
      ttsCharacters: 0,
    });

    // An out-of-date entry is not a hit.
    const padded = await smallItems((set) => {
      set.padMs = 300;
    });
    expect(planSpeechRun(padded, full)).toMatchObject({ cached: 1, clipTranscriptions: 6, roundTripTranscriptions: 0 });
  });

  it(
    "plans the real speech set with an empty cache",
    async () => {
      const target: SpeechRunTarget = {
        stt: { provider: "deepgram", model: "nova-3" },
        tts: { provider: "deepgram", model: "aura-2-phoebe-en" },
      };
      const items = await buildSpeechItems(await loadSpeechSet(), target);
      const clips = items.flatMap((item) => (item.kind === "clip" ? [item] : []));
      expect(items.length).toBe(196);
      expect(clips.length).toBe(189);
      expect(new Set(clips.map((item) => (item.request.input.kind === "clip" ? item.request.input.audioSha256 : ""))).size).toBe(
        189,
      );

      const plan = planSpeechRun(items, null);
      expect(plan).toEqual({
        items: 196,
        cached: 0,
        transcriptions: 196,
        clipTranscriptions: 189,
        roundTripTranscriptions: 7,
        audioMs: 604526.125,
        ttsCharacters: 495,
      });
      const lines = formatSpeechPlan(plan, target).split("\n");
      expect(lines[0]).toBe("Plan of the live run (STT deepgram nova-3, TTS deepgram aura-2-phoebe-en):");
      expect(lines[1]).toBe("- Transcriptions: 196 (189 clips, 7 round-trip rows). In the cache: 0 of 196.");
      expect(lines[2]).toBe("- Audio of the clips: 10.08 min.");
      expect(lines[3]).toBe("- TTS requests: 7. TTS characters: 495.");
    },
    120_000,
  );
});

describe("recordSpeechRun", () => {
  it("records one transcript for each item that is not in the cache", async () => {
    const items = await smallItems();
    const transcriber = new FakeTranscriber();
    const synthesizer = new FakeSynthesizer();
    const entries: { readonly where: string; readonly size: number }[] = [];
    const result = await recordSpeechRun({
      items,
      cache: emptyTranscriptCache("fake-stt", "m1"),
      transcriber,
      synthesizer,
      signal: new AbortController().signal,
      now: () => NOW,
      onEntry: async (cache, item) => {
        await Promise.resolve();
        entries.push({ where: where(item), size: cache.entries.length });
      },
    });

    expect(result.recorded).toBe(7);
    expect(entries).toEqual(items.map((item, index) => ({ where: where(item), size: index + 1 })));
    expect(transcriber.calls.length).toBe(7);
    expect(synthesizer.texts).toEqual(["Order 1 0 4 2 is here."]);
    items.forEach((item, index) => {
      const lookup = findTranscript(result.cache, item.request);
      expect(lookup.status).toBe("hit");
      if (lookup.status === "hit") {
        expect(lookup.entry.transcript).toBe(`heard ${index + 1}`);
        expect(lookup.entry.recordedAt).toBe(NOW);
      }
      if (item.kind === "clip") {
        expect(transcriber.calls[index]).toBe(item.samples16k);
      }
    });

    // A second run: only the missing entry gets a client call.
    const partial: TranscriptCache = {
      ...result.cache,
      entries: result.cache.entries.filter((entry) => !(entry.conditionId === "clean" && entry.itemId === "human-2")),
    };
    const again = new FakeTranscriber();
    const againSynthesizer = new FakeSynthesizer();
    const second = await recordSpeechRun({
      items,
      cache: partial,
      transcriber: again,
      synthesizer: againSynthesizer,
      signal: new AbortController().signal,
      now: () => NOW,
    });
    expect(second.recorded).toBe(1);
    expect(again.calls).toEqual([items[2]?.kind === "clip" ? items[2].samples16k : null]);
    expect(againSynthesizer.texts).toEqual([]);

    // A third run with the full cache: no client call.
    const third = new FakeTranscriber();
    const thirdResult = await recordSpeechRun({
      items,
      cache: second.cache,
      transcriber: third,
      synthesizer: new FakeSynthesizer(),
      signal: new AbortController().signal,
      now: () => NOW,
    });
    expect(thirdResult.recorded).toBe(0);
    expect(third.calls.length).toBe(0);
    expect(thirdResult.cache).toEqual(second.cache);
  });

  it("sends the TTS audio to the STT at 16 kHz", async () => {
    const items = await smallItems();
    const roundTrip = items.filter((item) => item.kind === "round-trip");
    const transcriber = new FakeTranscriber();
    const synthesizer = new FakeSynthesizer();
    const result = await recordSpeechRun({
      items: roundTrip,
      cache: emptyTranscriptCache("fake-stt", "m1"),
      transcriber,
      synthesizer,
      signal: new AbortController().signal,
      now: () => NOW,
    });

    const ttsAudio = synthesizer.outputs[0] ?? new Int16Array(0);
    expect(ttsAudio.length).toBe(22 * 480);
    const expected = resample24kTo16k(ttsAudio);
    // 24 kHz to 16 kHz: 2 output samples for 3 input samples, with 1 sample of tolerance at the end.
    expect(Math.abs(expected.length - (ttsAudio.length * 2) / 3)).toBeLessThanOrEqual(1);
    expect(transcriber.calls).toEqual([expected]);

    const item = roundTrip[0];
    if (item === undefined) {
      throw new Error("The small set has no round-trip item.");
    }
    expect(result.recorded).toBe(1);
    const lookup = findTranscript(result.cache, item.request);
    expect(lookup.status).toBe("hit");
    if (lookup.status === "hit") {
      // The length of the 16 kHz STT input, not the length of the 24 kHz TTS audio.
      expect(lookup.entry.audioMs).toBe((expected.length * 1000) / 16000);
    }
  });

  it("stops after the limit", async () => {
    const items = await smallItems();
    const transcriber = new FakeTranscriber();
    const synthesizer = new FakeSynthesizer();
    const result = await recordSpeechRun({
      items,
      cache: emptyTranscriptCache("fake-stt", "m1"),
      transcriber,
      synthesizer,
      signal: new AbortController().signal,
      now: () => NOW,
      limit: 2,
    });
    expect(result.recorded).toBe(2);
    expect(transcriber.calls.length).toBe(2);
    expect(result.cache.entries.map(where)).toEqual(["clean/bench-01", "clean/human-1"]);

    // The next run with the same limit continues after the cached items.
    const next = new FakeTranscriber();
    const nextResult = await recordSpeechRun({
      items,
      cache: result.cache,
      transcriber: next,
      synthesizer,
      signal: new AbortController().signal,
      now: () => NOW,
      limit: 2,
    });
    expect(nextResult.recorded).toBe(2);
    expect(next.calls).toEqual(
      items.slice(2, 4).map((item) => (item.kind === "clip" ? item.samples16k : null)),
    );
    expect(synthesizer.texts).toEqual([]);
  });

  it("stops at the first client error", async () => {
    const items = await smallItems();
    const failure = new Error("STT failed");
    const transcriber = new FakeTranscriber(3, failure);
    const synthesizer = new FakeSynthesizer();
    const seen: string[] = [];
    let lastCache: TranscriptCache | null = null;
    await expect(
      recordSpeechRun({
        items,
        cache: emptyTranscriptCache("fake-stt", "m1"),
        transcriber,
        synthesizer,
        signal: new AbortController().signal,
        now: () => NOW,
        onEntry: (cache, item) => {
          lastCache = cache;
          seen.push(where(item));
        },
      }),
    ).rejects.toBe(failure);
    expect(seen).toEqual(["clean/bench-01", "clean/human-1"]);
    expect(transcriber.calls.length).toBe(3);
    expect(synthesizer.texts).toEqual([]);
    expect((lastCache as TranscriptCache | null)?.entries.length).toBe(2);

    // A TTS error also stops the run, and the STT gets no call for that item.
    const roundTrip = items.filter((item) => item.kind === "round-trip");
    const ttsFailure = new Error("TTS failed");
    const sttAfterTts = new FakeTranscriber();
    const failingTts: TextSynthesizer = {
      name: "fake-tts",
      synthesize: () => Promise.reject(ttsFailure),
    };
    await expect(
      recordSpeechRun({
        items: roundTrip,
        cache: emptyTranscriptCache("fake-stt", "m1"),
        transcriber: sttAfterTts,
        synthesizer: failingTts,
        signal: new AbortController().signal,
        now: () => NOW,
      }),
    ).rejects.toBe(ttsFailure);
    expect(sttAfterTts.calls.length).toBe(0);
  });

  it("makes no call after an abort", async () => {
    const items = await smallItems();
    const controller = new AbortController();
    controller.abort();
    const transcriber = new FakeTranscriber();
    const synthesizer = new FakeSynthesizer();
    const error = await recordSpeechRun({
      items,
      cache: emptyTranscriptCache("fake-stt", "m1"),
      transcriber,
      synthesizer,
      signal: controller.signal,
      now: () => NOW,
    }).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect((error as { name?: unknown } | null)?.name).toBe("AbortError");
    expect(transcriber.calls.length).toBe(0);
    expect(synthesizer.texts.length).toBe(0);

    // An abort during the run: the item after the abort gets no call.
    const during = new AbortController();
    const counting = new FakeTranscriber();
    let entries = 0;
    const duringError = await recordSpeechRun({
      items,
      cache: emptyTranscriptCache("fake-stt", "m1"),
      transcriber: counting,
      synthesizer,
      signal: during.signal,
      now: () => NOW,
      onEntry: () => {
        entries += 1;
        if (entries === 2) {
          during.abort();
        }
      },
    }).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect((duringError as { name?: unknown } | null)?.name).toBe("AbortError");
    expect(counting.calls.length).toBe(2);
  });
});

describe("replaySpeechRun", () => {
  it("gives no row for an absent or out-of-date entry", async () => {
    const items = await smallItems();
    const none = replaySpeechRun(items, null);
    expect(none.rows).toEqual([]);
    expect(none.misses.map((miss) => miss.reason)).toEqual(Array(7).fill("absent"));
    expect(replaySpeechRun(items, emptyTranscriptCache("fake-stt", "m1")).misses.length).toBe(7);

    const cache = await record(items);
    const full = replaySpeechRun(items, cache);
    expect(full.misses).toEqual([]);
    expect(full.rows).toEqual(
      items.map((item, index) => ({
        itemId: item.itemId,
        conditionId: item.conditionId,
        speaker: item.speaker,
        score: scoreTranscript(item.label, `heard ${index + 1}`),
      })),
    );

    // One absent entry and one out-of-date entry (a different text of the TTS).
    const otherTts = await smallItems(undefined, { ...TARGET, tts: { provider: "fake-tts", model: "v2" } });
    const partial: TranscriptCache = {
      ...cache,
      entries: cache.entries.filter((entry) => !(entry.conditionId === "white-10db" && entry.itemId === "bench-01")),
    };
    const mixed = replaySpeechRun(otherTts, partial);
    expect(mixed.misses).toEqual([
      { itemId: "bench-01", conditionId: "white-10db", reason: "absent" },
      { itemId: "rt-1", conditionId: "tts-round-trip", reason: "out_of_date" },
    ]);
    expect(mixed.rows.map(where)).toEqual([
      "clean/bench-01",
      "clean/human-1",
      "clean/human-2",
      "white-10db/human-1",
      "white-10db/human-2",
    ]);
  });
});

describe("summarizeSpeechReplay", () => {
  it("gives no summary for a condition that is not complete", async () => {
    const items = await smallItems();
    const cache = await record(items);
    const full = summarizeSpeechReplay(items, replaySpeechRun(items, cache));
    expect(full.map(({ id, expected, cached }) => ({ id, expected, cached }))).toEqual([
      { id: "clean", expected: 3, cached: 3 },
      { id: "white-10db", expected: 3, cached: 3 },
      { id: "tts-round-trip", expected: 1, cached: 1 },
    ]);
    expect(full[0]?.summary).toMatchObject({ key: "clean", clips: 3, idClips: 1, noIdClips: 2 });
    expect(full[2]?.summary).toMatchObject({ key: "tts-round-trip", clips: 1, idClips: 1 });

    const partial: TranscriptCache = {
      ...cache,
      entries: cache.entries.filter((entry) => !(entry.conditionId === "white-10db" && entry.itemId === "human-1")),
    };
    const results = summarizeSpeechReplay(items, replaySpeechRun(items, partial));
    expect(results[1]).toEqual({ id: "white-10db", expected: 3, cached: 2, summary: null });
    expect(results[0]).toEqual(full[0]);
    expect(results[2]).toEqual(full[2]);

    expect(summarizeSpeechReplay(items, replaySpeechRun(items, null))).toEqual([
      { id: "clean", expected: 3, cached: 0, summary: null },
      { id: "white-10db", expected: 3, cached: 0, summary: null },
      { id: "tts-round-trip", expected: 1, cached: 0, summary: null },
    ]);
  });
});
