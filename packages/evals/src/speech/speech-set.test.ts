import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseSpeechSet } from "./speech-set.js";

function minimalSet(): Record<string, unknown> {
  return {
    version: 1,
    sampleRate: 16000,
    padMs: 250,
    snrDb: [20, 10],
    noise: [
      { id: "white", kind: "white", seed: 1 },
      { id: "room", kind: "clip", wav: "fixtures/room.wav", segment: { startMs: 0, endMs: 1000 }, note: "Fan." },
    ],
    clips: [
      {
        id: "bench-01",
        wav: "fixtures/bench/line-01.wav",
        text: "Check order 1042",
        orderId: "1042",
        speaker: "synthetic",
        source: { kind: "bench", manifest: "fixtures/bench/manifest.json", index: 1 },
      },
      {
        id: "human-1",
        wav: "fixtures/talk.wav",
        segment: { startMs: 100, endMs: 900 },
        text: "What time is it?",
        orderId: null,
        speaker: "human",
        source: { kind: "audacity", labels: "fixtures/talk.labels.txt", index: 1 },
      },
    ],
    roundTrip: [{ id: "rt-1", text: "Order 1042 is here.", knownIds: ["1042"], orderId: "1042" }],
  };
}

function clipAt(set: Record<string, unknown>, index: number): Record<string, unknown> {
  const clips = set.clips as Record<string, unknown>[];
  const clip = clips[index];
  if (clip === undefined) {
    throw new Error(`No clip ${index}`);
  }
  return clip;
}

function issuesOf(set: Record<string, unknown>): readonly string[] {
  const result = parseSpeechSet(set);
  if (result.ok) {
    throw new Error("Expected parseSpeechSet to reject the set");
  }
  return result.issues;
}

describe("parseSpeechSet", () => {
  it("accepts a minimal valid set", () => {
    const result = parseSpeechSet(minimalSet());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.set.clips.map((clip) => clip.id)).toEqual(["bench-01", "human-1"]);
      expect(result.set.noise.map((noise) => noise.kind)).toEqual(["white", "clip"]);
    }
  });

  it("accepts the speech set file of the package", async () => {
    const text = await readFile(new URL("../../speech/speech-set.json", import.meta.url), "utf8");
    const result = parseSpeechSet(JSON.parse(text));
    expect(result.ok ? [] : result.issues).toEqual([]);
    if (result.ok) {
      expect(result.set.clips.length).toBe(27);
      expect(result.set.noise.length).toBe(2);
      expect(result.set.roundTrip.length).toBe(7);
    }
  });

  it("accepts empty noise and round-trip lists", () => {
    const set = minimalSet();
    set.noise = [];
    set.roundTrip = [];
    expect(parseSpeechSet(set).ok).toBe(true);
  });

  it("rejects an unknown field", () => {
    const set = minimalSet();
    clipAt(set, 0).language = "en";
    expect(issuesOf(set)).toEqual([expect.stringMatching(/^clips\[0\]: .*language/)]);
  });

  it("rejects another version and another sample rate", () => {
    const set = minimalSet();
    set.version = 2;
    set.sampleRate = 48000;
    const issues = issuesOf(set);
    expect(issues).toContainEqual(expect.stringMatching(/^version: /));
    expect(issues).toContainEqual(expect.stringMatching(/^sampleRate: /));
  });

  it("rejects a padMs outside 0 to 2000", () => {
    const set = minimalSet();
    set.padMs = 2001;
    expect(issuesOf(set)).toEqual([expect.stringMatching(/^padMs: /)]);
  });

  it("rejects an id that is not kebab case", () => {
    const set = minimalSet();
    clipAt(set, 0).id = "Bench_01";
    expect(issuesOf(set)).toEqual([expect.stringMatching(/^clips\[0\]\.id: /)]);
  });

  it.each([
    ["an absolute path", "/fixtures/talk.wav", /leading \//],
    ["a drive letter", "C:/fixtures/talk.wav", /drive letter/],
    ["a .. part", "fixtures/../talk.wav", /\.\. part/],
    ["a backslash", "fixtures\\talk.wav", /Use \/ in a path/],
    ["no .wav", "fixtures/talk.mp3", /must end in \.wav/],
  ])("rejects a WAV path with %s", (_name, wav, message) => {
    const set = minimalSet();
    clipAt(set, 1).wav = wav;
    const issues = issuesOf(set);
    expect(issues.length).toBeGreaterThan(0);
    for (const issue of issues) {
      expect(issue).toMatch(/^clips\[1\]\.wav: /);
    }
    expect(issues).toContainEqual(expect.stringMatching(message));
  });

  it("rejects a bad path of a label file", () => {
    const set = minimalSet();
    clipAt(set, 1).source = { kind: "audacity", labels: "../talk.labels.txt", index: 1 };
    expect(issuesOf(set)).toEqual(["clips[1].source.labels: Use a path with no .. part"]);
  });

  it.each([
    [500, 500],
    [600, 500],
  ])("rejects a segment from %i to %i ms", (startMs, endMs) => {
    const set = minimalSet();
    clipAt(set, 1).segment = { startMs, endMs };
    expect(issuesOf(set)).toEqual(["clips[1].segment.endMs: endMs must be more than startMs"]);
  });

  it("rejects an orderId with a letter", () => {
    const set = minimalSet();
    clipAt(set, 0).orderId = "10a2";
    expect(issuesOf(set)).toEqual(["clips[0].orderId: Use digits only"]);
  });

  it("rejects a knownIds entry with a letter", () => {
    const set = minimalSet();
    set.roundTrip = [{ id: "rt-1", text: "Order A1 is here.", knownIds: ["A1"], orderId: null }];
    expect(issuesOf(set)).toEqual(["roundTrip[0].knownIds[0]: Use digits only"]);
  });

  it("rejects an unknown speaker and an index of 0", () => {
    const set = minimalSet();
    clipAt(set, 0).speaker = "robot";
    clipAt(set, 0).source = { kind: "bench", manifest: "fixtures/bench/manifest.json", index: 0 };
    const issues = issuesOf(set);
    expect(issues).toContainEqual(expect.stringMatching(/^clips\[0\]\.speaker: /));
    expect(issues).toContainEqual(expect.stringMatching(/^clips\[0\]\.source\.index: /));
  });

  it("rejects a duplicate id across the lists", () => {
    const set = minimalSet();
    set.roundTrip = [{ id: "room", text: "Hello.", knownIds: [], orderId: null }];
    expect(issuesOf(set)).toEqual(['roundTrip[0].id: Duplicate id "room" (first used in noise[1])']);
  });

  it("rejects a duplicate SNR", () => {
    const set = minimalSet();
    set.snrDb = [20, 10, 20];
    expect(issuesOf(set)).toEqual(["snrDb[2]: Duplicate SNR 20 (first at snrDb[0])"]);
  });

  it.each([61, -1, 7.5])("rejects the SNR %s", (snr) => {
    const set = minimalSet();
    set.snrDb = [snr];
    expect(issuesOf(set)).toEqual([expect.stringMatching(/^snrDb\[0\]: /)]);
  });

  it("rejects an empty SNR list", () => {
    const set = minimalSet();
    set.snrDb = [];
    expect(issuesOf(set)).toEqual([expect.stringMatching(/^snrDb: /)]);
  });

  it("rejects the seed 2^32", () => {
    const set = minimalSet();
    set.noise = [{ id: "white", kind: "white", seed: 2 ** 32 }];
    expect(issuesOf(set)).toEqual([expect.stringMatching(/^noise\[0\]\.seed: /)]);
  });

  it("rejects a clip noise with no segment", () => {
    const set = minimalSet();
    set.noise = [{ id: "room", kind: "clip", wav: "fixtures/room.wav" }];
    expect(issuesOf(set)).toEqual([expect.stringMatching(/^noise\[0\]\.segment: /)]);
  });

  it("rejects an empty clip list", () => {
    const set = minimalSet();
    set.clips = [];
    expect(issuesOf(set)).toEqual([expect.stringMatching(/^clips: /)]);
  });

  it("rejects input that is not an object", () => {
    expect(issuesOf([] as unknown as Record<string, unknown>)).toEqual([expect.stringMatching(/^\(root\): /)]);
  });
});
