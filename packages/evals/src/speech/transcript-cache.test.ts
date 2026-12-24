import { createHash } from "node:crypto";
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
  type TranscriptCache,
  TranscriptCacheError,
  transcriptCacheFile,
  transcriptKey,
  type TranscriptRequest,
  writeTranscriptCache,
} from "./transcript-cache.js";

const HEX64 = /^[0-9a-f]{64}$/;
const SHA_1 = "1".repeat(64);
const SHA_2 = "2".repeat(64);
const AT = "2026-12-24T03:00:00.000+00:00";

function clip(itemId: string, conditionId: string, audioSha256 = SHA_1, model = "nova-3"): TranscriptRequest {
  return { itemId, conditionId, provider: "deepgram", model, input: { kind: "clip", audioSha256 } };
}

function tts(provider: string, model: string, text: string): TranscriptRequest {
  return {
    itemId: "rt-2",
    conditionId: "tts-round-trip",
    provider: "deepgram",
    model: "nova-3",
    input: { kind: "tts", provider, model, text },
  };
}

function done(transcript: string, audioMs = 2000): { transcript: string; audioMs: number; recordedAt: string } {
  return { transcript, audioMs, recordedAt: AT };
}

function sampleCache(): TranscriptCache {
  let cache = emptyTranscriptCache("deepgram", "nova-3");
  cache = putTranscript(cache, clip("clip-1", "clean"), done("Where is order 1042?"));
  cache = putTranscript(cache, tts("deepgram", "aura-2-phoebe-en", "Order 7 is late."), done("", 900));
  return cache;
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (reason: unknown) => reason,
  );
}

describe("transcript cache", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-transcript-cache-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("gives the SHA-256 of the PCM16LE bytes", () => {
    const samples = new Int16Array([0, 1, -1, 32767, -32768]);
    const bytes = Buffer.from([0x00, 0x00, 0x01, 0x00, 0xff, 0xff, 0xff, 0x7f, 0x00, 0x80]);
    const expected = createHash("sha256").update(bytes).digest("hex");
    expect(sha256OfPcm16(samples)).toBe(expected);
    expect(sha256OfPcm16(new Int16Array([1, -2]))).toBe("dd8b10d263a3a65c4bfc3680c3378c52be146db147b84f14629585cf287d424a");
    expect(sha256OfPcm16(new Int16Array(0))).toBe(createHash("sha256").update(Buffer.alloc(0)).digest("hex"));
    expect(sha256OfPcm16(new Int16Array([2, 1]))).not.toBe(sha256OfPcm16(new Int16Array([1, 2])));
  });

  it("gives a different key for each change of the request", () => {
    const base = clip("clip-1", "clean");
    const key = transcriptKey(base);
    expect(key).toMatch(HEX64);
    expect(transcriptKey({ ...base })).toBe(key);
    expect(
      transcriptKey({
        model: "nova-3",
        input: { audioSha256: SHA_1, kind: "clip" },
        itemId: "clip-1",
        provider: "deepgram",
        conditionId: "clean",
      }),
    ).toBe(key);
    const keys = [
      key,
      transcriptKey({ ...base, itemId: "clip-2" }),
      transcriptKey({ ...base, conditionId: "babble-5db" }),
      transcriptKey({ ...base, provider: "groq" }),
      transcriptKey({ ...base, model: "nova-2" }),
      transcriptKey({ ...base, input: { kind: "clip", audioSha256: SHA_2 } }),
    ];
    expect(new Set(keys).size).toBe(6);
  });

  it("gives a different key for each change of the TTS input", () => {
    const keys = [
      transcriptKey(tts("deepgram", "aura-2-phoebe-en", "Order 7 is late.")),
      transcriptKey(tts("other-tts", "aura-2-phoebe-en", "Order 7 is late.")),
      transcriptKey(tts("deepgram", "aura-2-thalia-en", "Order 7 is late.")),
      transcriptKey(tts("deepgram", "aura-2-phoebe-en", "Order 8 is late.")),
    ];
    keys.forEach((key) => expect(key).toMatch(HEX64));
    expect(new Set(keys).size).toBe(4);
    expect(transcriptKey(tts("deepgram", "aura-2-phoebe-en", "Order 7 is late."))).toBe(keys[0]);
  });

  it("finds a hit, an absent entry and an out-of-date entry", () => {
    const empty = emptyTranscriptCache("deepgram", "nova-3");
    expect(empty).toEqual({ version: 1, provider: "deepgram", model: "nova-3", entries: [] });
    expect(findTranscript(empty, clip("clip-1", "clean"))).toEqual({ status: "absent" });

    const cache = putTranscript(empty, clip("clip-1", "clean"), done("Where is order 1042?"));
    const hit = findTranscript(cache, clip("clip-1", "clean"));
    expect(hit).toEqual({ status: "hit", entry: cache.entries[0] });

    const outOfDate = findTranscript(cache, clip("clip-1", "clean", SHA_2));
    expect(outOfDate).toEqual({ status: "out_of_date", entry: cache.entries[0] });
    expect(findTranscript(cache, clip("clip-2", "clean"))).toEqual({ status: "absent" });
    expect(findTranscript(cache, clip("clip-1", "white-10db"))).toEqual({ status: "absent" });
  });

  it("keeps one entry for each item and condition", () => {
    const empty = emptyTranscriptCache("deepgram", "nova-3");
    const once = putTranscript(empty, clip("x", "clean"), done("old"));
    const twice = putTranscript(once, clip("x", "clean", SHA_2), done("new", 1200));
    expect(twice.entries).toHaveLength(1);
    expect(twice.entries[0]).toMatchObject({ transcript: "new", audioMs: 1200, key: transcriptKey(clip("x", "clean", SHA_2)) });
    expect(once.entries[0]?.transcript).toBe("old");
    expect(empty.entries).toHaveLength(0);

    let cache = empty;
    for (const [itemId, conditionId] of [
      ["b", "clean"],
      ["a", "white-10db"],
      ["a", "clean"],
      ["B", "clean"],
    ] as const) {
      cache = putTranscript(cache, clip(itemId, conditionId), done(`${itemId}/${conditionId}`));
    }
    expect(cache.entries.map((entry) => `${entry.itemId}/${entry.conditionId}`)).toEqual([
      "B/clean",
      "a/clean",
      "a/white-10db",
      "b/clean",
    ]);
    expect(() => putTranscript(empty, clip("x", "clean", SHA_1, "nova-2"), done("x"))).toThrow(Error);
    expect(() => putTranscript(empty, { ...clip("x", "clean"), provider: "groq" }, done("x"))).toThrow(Error);
  });

  it("writes one entry on each line and reads the same cache", () => {
    const cache = sampleCache();
    const text = serializeTranscriptCache(cache);
    expect(text.endsWith("}\n")).toBe(true);
    const entryLines = text.split("\n").filter((line) => line.startsWith("    {"));
    expect(entryLines).toHaveLength(2);
    expect(entryLines[0]?.startsWith('    {"key":')).toBe(true);
    const first = JSON.parse(entryLines[0]?.trim().replace(/,$/, "") ?? "{}") as Record<string, unknown>;
    expect(Object.keys(first)).toEqual(["key", "itemId", "conditionId", "input", "transcript", "audioMs", "recordedAt"]);

    const parsed = parseTranscriptCache(JSON.parse(text));
    expect(parsed).toEqual({ ok: true, cache });
    expect(cache.entries.some((entry) => entry.transcript === "")).toBe(true);

    const emptyText = serializeTranscriptCache(emptyTranscriptCache("deepgram", "nova-3"));
    expect(parseTranscriptCache(JSON.parse(emptyText))).toEqual({
      ok: true,
      cache: emptyTranscriptCache("deepgram", "nova-3"),
    });
  });

  it("gives null for an absent file", async () => {
    const file = transcriptCacheFile("deepgram", "nova-3", path.join(dir, "a", "b"));
    await expect(readTranscriptCache(file)).resolves.toBeNull();
    const cache = sampleCache();
    await writeTranscriptCache(file, cache);
    await expect(readTranscriptCache(file)).resolves.toEqual(cache);
    expect(await readFile(file, "utf8")).toBe(serializeTranscriptCache(cache));
  });

  it("rejects a file with a key that does not agree", async () => {
    const file = transcriptCacheFile("deepgram", "nova-3", dir);
    const json = JSON.parse(serializeTranscriptCache(sampleCache())) as { entries: { conditionId: string }[] };
    const entry = json.entries[1];
    if (entry === undefined) {
      throw new Error("The sample cache has fewer than 2 entries.");
    }
    entry.conditionId = "clean";
    await writeFile(file, JSON.stringify(json), "utf8");

    const error = await errorOf(readTranscriptCache(file));
    expect(error).toBeInstanceOf(TranscriptCacheError);
    const cacheError = error as TranscriptCacheError;
    expect(cacheError.name).toBe("TranscriptCacheError");
    expect(cacheError.problems).toContainEqual(expect.stringMatching(/^entries\[1\]\.key: .*does not agree/));
    expect(cacheError.message).toContain(file);

    const otherModel = { ...(JSON.parse(serializeTranscriptCache(sampleCache())) as object), model: "nova-2" };
    const parsed = parseTranscriptCache(otherModel);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? [] : parsed.issues.filter((issue) => issue.includes("does not agree"))).toHaveLength(2);
  });

  it("rejects a file with a wrong name", async () => {
    const wrong = path.join(dir, "deepgram--nova-2.json");
    await writeFile(wrong, serializeTranscriptCache(sampleCache()), "utf8");
    const error = await errorOf(readTranscriptCache(wrong));
    expect(error).toBeInstanceOf(TranscriptCacheError);
    expect((error as TranscriptCacheError).problems[0]).toContain("deepgram--nova-3.json");

    const notWritten = path.join(dir, "sub", "groq--nova-3.json");
    await expect(writeTranscriptCache(notWritten, sampleCache())).rejects.toBeInstanceOf(TranscriptCacheError);
    await expect(readTranscriptCache(notWritten)).resolves.toBeNull();

    const notJson = transcriptCacheFile("deepgram", "nova-3", dir);
    await writeFile(notJson, "{", "utf8");
    await expect(readTranscriptCache(notJson)).rejects.toBeInstanceOf(TranscriptCacheError);
  });

  it("rejects values that the format does not allow", () => {
    const valid = JSON.parse(serializeTranscriptCache(sampleCache())) as Record<string, unknown> & {
      entries: Record<string, unknown>[];
    };
    const withEntry = (change: Record<string, unknown>): unknown => ({
      ...valid,
      entries: [{ ...valid.entries[0], ...change }],
    });
    const cases: [string, unknown][] = [
      ["version", { ...valid, version: 2 }],
      ["provider", { ...valid, provider: "Deep gram" }],
      ["extra field", { ...valid, note: "x" }],
      ["extra entry field", withEntry({ note: "x" })],
      ["audioMs 0", withEntry({ audioMs: 0 })],
      ["empty itemId", withEntry({ itemId: "" })],
      ["recordedAt", withEntry({ recordedAt: "2026-12-24 03:00" })],
      ["audioSha256", withEntry({ input: { kind: "clip", audioSha256: "A".repeat(64) } })],
      ["empty text", withEntry({ input: { kind: "tts", provider: "deepgram", model: "aura-2", text: "" } })],
      ["key format", withEntry({ key: "abc" })],
    ];
    for (const [label, input] of cases) {
      const result = parseTranscriptCache(input);
      expect(result.ok, label).toBe(false);
      if (!result.ok) {
        result.issues.forEach((issue) => expect(issue, label).toMatch(/^\S+: [^\n]+$/));
      }
    }

    const first = valid.entries[0];
    const duplicate = parseTranscriptCache({ ...valid, entries: [first, first] });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.ok ? [] : duplicate.issues).toContainEqual(expect.stringContaining("entries[1]"));
  });

  it("names the cache file of a provider and a model", () => {
    expect(transcriptCacheFile("deepgram", "nova-3")).toBe(path.join(DEFAULT_TRANSCRIPT_CACHE_DIR, "deepgram--nova-3.json"));
    expect(transcriptCacheFile("groq", "whisper-large-v3", dir)).toBe(path.join(dir, "groq--whisper-large-v3.json"));
    expect(DEFAULT_TRANSCRIPT_CACHE_DIR.split(/[\\/]+/).slice(-4)).toEqual(["packages", "evals", "speech", "transcripts"]);
    expect(() => transcriptCacheFile("Deep gram", "nova-3")).toThrow(RangeError);
    expect(() => transcriptCacheFile("deepgram", "../nova-3")).toThrow(RangeError);
    expect(() => transcriptCacheFile("deepgram", "")).toThrow(RangeError);
  });
});
