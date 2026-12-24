// Locked contract test of run 20261224-0232-speech, subtask S2. The verifier wrote it before the code.
// Do not change this file. It tests the rules C-1 to C-10 of the plan. It writes files only below os.tmpdir().
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TRANSCRIPT_CACHE_DIR,
  emptyTranscriptCache,
  findTranscript,
  parseTranscriptCache,
  putTranscript,
  readTranscriptCache,
  serializeTranscriptCache,
  sha256OfPcm16,
  TRANSCRIPT_CACHE_VERSION,
  type TranscriptCache,
  TranscriptCacheError,
  transcriptCacheFile,
  transcriptKey,
  type TranscriptRequest,
  writeTranscriptCache,
} from "./transcript-cache.js";

const HEX64 = /^[0-9a-f]{64}$/;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const RECORDED_AT = "2026-12-24T02:32:00.000Z";

interface ClipChange {
  readonly itemId?: string;
  readonly conditionId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly audioSha256?: string;
}

function clipRequest(change: ClipChange = {}): TranscriptRequest {
  return {
    itemId: change.itemId ?? "bench-01",
    conditionId: change.conditionId ?? "clean",
    provider: change.provider ?? "deepgram",
    model: change.model ?? "nova-3",
    input: { kind: "clip", audioSha256: change.audioSha256 ?? SHA_A },
  };
}

interface TtsChange {
  readonly provider?: string;
  readonly model?: string;
  readonly text?: string;
}

function ttsRequest(change: TtsChange = {}): TranscriptRequest {
  return {
    itemId: "rt-1",
    conditionId: "tts-round-trip",
    provider: "deepgram",
    model: "nova-3",
    input: {
      kind: "tts",
      provider: change.provider ?? "deepgram",
      model: change.model ?? "aura-2-phoebe-en",
      text: change.text ?? "Order 1 0 4 2 is here.",
    },
  };
}

function result(transcript: string, audioMs = 1500): { transcript: string; audioMs: number; recordedAt: string } {
  return { transcript, audioMs, recordedAt: RECORDED_AT };
}

/** A cache with 2 entries. One entry has an empty transcript. */
function twoEntryCache(): TranscriptCache {
  let cache = emptyTranscriptCache("deepgram", "nova-3");
  cache = putTranscript(cache, clipRequest({ itemId: "bench-01" }), result("Check order 1042."));
  cache = putTranscript(cache, clipRequest({ itemId: "human-1", audioSha256: SHA_B }), result("", 1300));
  return cache;
}

describe("transcript cache (contract)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-transcript-cache-contract-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("contract: gives the SHA-256 of the PCM16LE bytes", () => {
    expect(TRANSCRIPT_CACHE_VERSION).toBe(1);
    expect(sha256OfPcm16(new Int16Array([1, -2]))).toBe("dd8b10d263a3a65c4bfc3680c3378c52be146db147b84f14629585cf287d424a");
    expect(sha256OfPcm16(new Int16Array(16))).toMatch(HEX64);
  });

  it("contract: gives a key that changes with each field of a clip request, and not with the key sequence", () => {
    const base = clipRequest();
    const key = transcriptKey(base);
    expect(key).toMatch(HEX64);
    const reordered: TranscriptRequest = {
      input: { audioSha256: SHA_A, kind: "clip" },
      model: "nova-3",
      provider: "deepgram",
      conditionId: "clean",
      itemId: "bench-01",
    };
    expect(transcriptKey(reordered)).toBe(key);

    const changed = [
      clipRequest({ itemId: "bench-02" }),
      clipRequest({ conditionId: "white-10db" }),
      clipRequest({ provider: "other-stt" }),
      clipRequest({ model: "nova-2" }),
      clipRequest({ audioSha256: SHA_B }),
    ].map((request) => transcriptKey(request));
    expect(new Set([key, ...changed]).size).toBe(6);
  });

  it("contract: gives a key that changes with each field of a TTS input", () => {
    const keys = [
      ttsRequest(),
      ttsRequest({ provider: "elevenlabs" }),
      ttsRequest({ model: "aura-2-thalia-en" }),
      ttsRequest({ text: "Order 1 0 4 3 is here." }),
    ].map((request) => transcriptKey(request));
    keys.forEach((key) => expect(key).toMatch(HEX64));
    expect(new Set(keys).size).toBe(4);
  });

  it("contract: finds a hit, an absent entry and an out-of-date entry", () => {
    const empty = emptyTranscriptCache("deepgram", "nova-3");
    expect(findTranscript(empty, clipRequest())).toEqual({ status: "absent" });

    const cache = putTranscript(empty, clipRequest(), result("Check order 1042."));
    const hit = findTranscript(cache, clipRequest());
    expect(hit.status).toBe("hit");
    expect(hit.status === "absent" ? null : hit.entry.transcript).toBe("Check order 1042.");
    expect(hit.status === "absent" ? null : hit.entry.key).toBe(transcriptKey(clipRequest()));

    const outOfDate = findTranscript(cache, clipRequest({ audioSha256: SHA_B }));
    expect(outOfDate.status).toBe("out_of_date");
    expect(findTranscript(cache, clipRequest({ conditionId: "white-10db" }))).toEqual({ status: "absent" });
  });

  it("contract: keeps one entry for each item and condition, in sequence, and does not change its input", () => {
    const empty = emptyTranscriptCache("deepgram", "nova-3");
    const emptyText = JSON.stringify(empty);

    const twice = putTranscript(putTranscript(empty, clipRequest(), result("first")), clipRequest(), result("second"));
    expect(twice.entries.length).toBe(1);
    expect(twice.entries[0]?.transcript).toBe("second");

    const c1 = putTranscript(empty, clipRequest({ itemId: "b", conditionId: "clean" }), result("1"));
    const c1Text = JSON.stringify(c1);
    const c2 = putTranscript(c1, clipRequest({ itemId: "a", conditionId: "white-10db" }), result("2"));
    const c3 = putTranscript(c2, clipRequest({ itemId: "a", conditionId: "clean" }), result("3"));
    expect(c3.entries.map((entry) => [entry.itemId, entry.conditionId])).toEqual([
      ["a", "clean"],
      ["a", "white-10db"],
      ["b", "clean"],
    ]);
    expect(JSON.stringify(empty)).toBe(emptyText);
    expect(JSON.stringify(c1)).toBe(c1Text);
    expect(c3.provider).toBe("deepgram");
    expect(c3.model).toBe("nova-3");

    expect(() => putTranscript(empty, clipRequest({ model: "nova-2" }), result("x"))).toThrow(Error);
    expect(() => putTranscript(empty, clipRequest({ provider: "other-stt" }), result("x"))).toThrow(Error);
  });

  it("contract: writes one entry on each line and parses the same cache", () => {
    const cache = twoEntryCache();
    const text = serializeTranscriptCache(cache);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text.split("\n").filter((line) => line.startsWith("    {")).length).toBe(2);
    const parsed = parseTranscriptCache(JSON.parse(text));
    expect(parsed.ok).toBe(true);
    expect(parsed.ok ? parsed.cache : null).toEqual(cache);
  });

  it("contract: gives null for an absent file, and writes then reads an equal cache in a new directory", async () => {
    const file = transcriptCacheFile("deepgram", "nova-3", path.join(dir, "new", "transcripts"));
    expect(file).toBe(path.join(dir, "new", "transcripts", "deepgram--nova-3.json"));
    await expect(readTranscriptCache(file)).resolves.toBeNull();
    const cache = twoEntryCache();
    await writeTranscriptCache(file, cache);
    await expect(readTranscriptCache(file)).resolves.toEqual(cache);
    expect(await readFile(file, "utf8")).toBe(serializeTranscriptCache(cache));
  });

  it("contract: rejects a file with an entry key that does not agree", async () => {
    const file = transcriptCacheFile("deepgram", "nova-3", dir);
    const json = JSON.parse(serializeTranscriptCache(twoEntryCache())) as { entries: { itemId: string }[] };
    const first = json.entries[0];
    if (first === undefined) {
      throw new Error("The cache has no entry.");
    }
    first.itemId = "zz-changed";
    await writeFile(file, `${JSON.stringify(json, null, 2)}\n`, "utf8");

    const error = await readTranscriptCache(file).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(TranscriptCacheError);
    const cacheError = error as TranscriptCacheError;
    expect(cacheError.name).toBe("TranscriptCacheError");
    expect(cacheError.file).toBe(file);
    expect(cacheError.problems.some((problem) => problem.includes("does not agree"))).toBe(true);
    expect(cacheError.message).toContain(file);
  });

  it("contract: rejects a valid cache in a file with a wrong name, and text that is not JSON", async () => {
    const wrongName = path.join(dir, "deepgram--nova-2.json");
    await writeFile(wrongName, serializeTranscriptCache(twoEntryCache()), "utf8");
    await expect(readTranscriptCache(wrongName)).rejects.toBeInstanceOf(TranscriptCacheError);

    const notJson = transcriptCacheFile("deepgram", "nova-3", dir);
    await writeFile(notJson, "not json\n", "utf8");
    await expect(readTranscriptCache(notJson)).rejects.toBeInstanceOf(TranscriptCacheError);
  });

  it("contract: names the default cache file and rejects a name that does not agree with the pattern", () => {
    expect(transcriptCacheFile("deepgram", "nova-3")).toBe(path.join(DEFAULT_TRANSCRIPT_CACHE_DIR, "deepgram--nova-3.json"));
    expect(path.isAbsolute(DEFAULT_TRANSCRIPT_CACHE_DIR)).toBe(true);
    const parts = DEFAULT_TRANSCRIPT_CACHE_DIR.split(/[\\/]+/).filter((part) => part !== "");
    expect(parts.slice(-4)).toEqual(["packages", "evals", "speech", "transcripts"]);
    expect(() => transcriptCacheFile("Deep gram", "nova-3")).toThrow(RangeError);
  });
});
