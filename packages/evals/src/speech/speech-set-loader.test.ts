import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodeFloat32Wav, encodePcm16Wav, float32ToInt16, generateWhiteNoise } from "@amadeus/audio";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { normalizeTranscript } from "./normalize.js";
import {
  loadSpeechSet,
  type LoadedSpeechSet,
  readSpeechClipSamples,
  readSpeechNoiseSamples,
  SPEECH_WHITE_NOISE_MS,
  SpeechSetLoadError,
} from "./speech-set-loader.js";

function sine(ms: number, sampleRate = 16000): Float32Array {
  const out = new Float32Array(Math.round((ms * sampleRate) / 1000));
  for (let i = 0; i < out.length; i++) {
    out[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }
  return out;
}

function pcmWav(samples: Float32Array, sampleRate = 16000, channels = 1): Uint8Array {
  return encodePcm16Wav(float32ToInt16(samples), sampleRate, channels);
}

const MANIFEST = "fixtures/bench/manifest.json";

function manifestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    voice: "test-voice",
    clips: [
      {
        index: 1,
        file: "line-01.wav",
        text: "Check order 1042",
        synthesisText: "Check order 1 0 4 2",
        expectedOrderId: "1042",
        durationMs: 1000,
        ...overrides,
      },
    ],
  });
}

const LABELS = "0.100000\t0.900000\tWhat time is it?\n1.000000\t1.500000\tThanks.\n";

function baseSet(): Record<string, unknown> {
  return {
    version: 1,
    sampleRate: 16000,
    padMs: 250,
    snrDb: [20, 10],
    noise: [
      { id: "white", kind: "white", seed: 7 },
      { id: "room", kind: "clip", wav: "fixtures/room.wav", segment: { startMs: 0, endMs: 1000 } },
    ],
    clips: [
      {
        id: "bench-01",
        wav: "fixtures/bench/line-01.wav",
        text: "Check order 1042",
        orderId: "1042",
        speaker: "synthetic",
        source: { kind: "bench", manifest: MANIFEST, index: 1 },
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

function row(set: Record<string, unknown>, list: "noise" | "clips" | "roundTrip", index: number): Record<string, unknown> {
  const entry = (set[list] as Record<string, unknown>[])[index];
  if (entry === undefined) {
    throw new Error(`No row ${list}[${index}]`);
  }
  return entry;
}

describe("loadSpeechSet on a temporary folder", () => {
  let root: string;
  let file: string;

  async function put(relativePath: string, data: string | Uint8Array): Promise<void> {
    const target = path.join(root, ...relativePath.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
  }

  async function problemsOf(set: Record<string, unknown> | string): Promise<readonly string[]> {
    await writeFile(file, typeof set === "string" ? set : JSON.stringify(set), "utf8");
    try {
      await loadSpeechSet(file, root);
    } catch (err) {
      if (err instanceof SpeechSetLoadError) {
        return err.problems;
      }
      throw err;
    }
    throw new Error("Expected loadSpeechSet to throw");
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "amadeus-speech-"));
    file = path.join(root, "speech-set.json");
    await put("fixtures/bench/line-01.wav", pcmWav(sine(1000)));
    await put(MANIFEST, manifestJson());
    await put("fixtures/talk.wav", pcmWav(sine(2000)));
    await put("fixtures/talk.labels.txt", LABELS);
    await put("fixtures/room.wav", pcmWav(generateWhiteNoise(16000, 3)));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("loads a valid set and reads its samples", async () => {
    await writeFile(file, JSON.stringify(baseSet()), "utf8");
    const loaded = await loadSpeechSet(file, root);
    expect(loaded.file).toBe(file);
    expect(loaded.rootDir).toBe(root);
    const human = loaded.set.clips[1];
    const room = loaded.set.noise[1];
    expect(human).toBeDefined();
    expect(room).toBeDefined();
    if (human !== undefined && room !== undefined) {
      expect((await readSpeechClipSamples(loaded, human)).length).toBe(800 * 16);
      expect((await readSpeechNoiseSamples(loaded, room)).length).toBe(16000);
    }
  });

  describe("check 1: JSON and schema", () => {
    it("reports a file that is not JSON", async () => {
      const problems = await problemsOf("{");
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/speech-set\.json: cannot read the file as JSON/);
    });

    it("reports schema issues in the issue path format", async () => {
      const set = baseSet();
      row(set, "clips", 0).orderId = "10a2";
      expect(await problemsOf(set)).toEqual(["clips[0].orderId: Use digits only"]);
    });
  });

  describe("check 2: WAV format", () => {
    it("reports a WAV file that does not exist", async () => {
      const set = baseSet();
      row(set, "noise", 1).wav = "fixtures/missing.wav";
      const problems = await problemsOf(set);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^noise\[1\] \(room\): cannot read fixtures\/missing\.wav \(/);
    });

    it("reports a file that is not a WAV file", async () => {
      await put("fixtures/room.wav", "not a wav file at all, but long enough for the 44-byte header check");
      const problems = await problemsOf(baseSet());
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^noise\[1\] \(room\): fixtures\/room\.wav is not a valid WAV file \(/);
    });

    it.each([
      ["48000 Hz", () => pcmWav(sine(1000, 48000), 48000), "pcm16, 1 channels, 48000 Hz"],
      ["2 channels", () => pcmWav(sine(1000), 16000, 2), "pcm16, 2 channels, 16000 Hz"],
      ["float32", () => encodeFloat32Wav(sine(1000), 16000), "float32, 1 channels, 16000 Hz"],
    ])("reports a WAV file with %s", async (_name, wav, found) => {
      await put("fixtures/room.wav", wav());
      expect(await problemsOf(baseSet())).toEqual([
        `noise[1] (room): fixtures/room.wav must be pcm16, mono, 16000 Hz (it is ${found})`,
      ]);
    });
  });

  describe("check 3: segment in the file", () => {
    it("reports a clip segment after the end of the file", async () => {
      await put("fixtures/talk.labels.txt", "0.100000\t2.500000\tWhat time is it?\n");
      const set = baseSet();
      row(set, "clips", 1).segment = { startMs: 100, endMs: 2500 };
      expect(await problemsOf(set)).toEqual([
        "clips[1] (human-1): the segment ends at 2500 ms, after the end of fixtures/talk.wav (2000.0 ms)",
      ]);
    });

    it("reports a noise segment after the end of the file", async () => {
      const set = baseSet();
      row(set, "noise", 1).segment = { startMs: 0, endMs: 1500 };
      expect(await problemsOf(set)).toEqual([
        "noise[1] (room): the segment ends at 1500 ms, after the end of fixtures/room.wav (1000.0 ms)",
      ]);
    });
  });

  describe("check 4: bench manifest entry and file", () => {
    it("reports an index that is not in the manifest", async () => {
      const set = baseSet();
      row(set, "clips", 0).source = { kind: "bench", manifest: MANIFEST, index: 2 };
      expect(await problemsOf(set)).toEqual([
        "clips[0] (bench-01): the manifest fixtures/bench/manifest.json has no clip with index 2",
      ]);
    });

    it("reports a manifest file that is not the clip WAV", async () => {
      await put(MANIFEST, manifestJson({ file: "line-02.wav" }));
      expect(await problemsOf(baseSet())).toEqual([
        "clips[0] (bench-01): the file of manifest clip 1 is fixtures/bench/line-02.wav, not fixtures/bench/line-01.wav",
      ]);
    });
  });

  describe("check 5: bench text, order ID and segment", () => {
    it("reports a text that is not the manifest text", async () => {
      const set = baseSet();
      row(set, "clips", 0).text = "Check order 1042 now";
      expect(await problemsOf(set)).toEqual([
        'clips[0] (bench-01): the text is not the text of manifest clip 1: "Check order 1042"',
      ]);
    });

    it("reports an orderId that is not the manifest order ID", async () => {
      await put(MANIFEST, manifestJson({ expectedOrderId: "1089" }));
      expect(await problemsOf(baseSet())).toEqual([
        'clips[0] (bench-01): orderId is "1042", but manifest clip 1 has "1089"',
      ]);
    });

    it("reports a bench clip with a segment", async () => {
      const set = baseSet();
      row(set, "clips", 0).segment = { startMs: 0, endMs: 500 };
      expect(await problemsOf(set)).toEqual(["clips[0] (bench-01): a bench clip must have no segment"]);
    });
  });

  describe("check 6: audacity label file and label", () => {
    it("reports a label file of another WAV file", async () => {
      await put("fixtures/other.labels.txt", LABELS);
      const set = baseSet();
      row(set, "clips", 1).source = { kind: "audacity", labels: "fixtures/other.labels.txt", index: 1 };
      expect(await problemsOf(set)).toEqual([
        "clips[1] (human-1): the label file fixtures/other.labels.txt is not the label file of fixtures/talk.wav",
      ]);
    });

    it.each(["fixtures/talk.txt", "fixtures/talk"])(
      "reports the label file %s, which is not fixtures/talk.labels.txt",
      async (labels) => {
        await put(labels, LABELS);
        const set = baseSet();
        row(set, "clips", 1).source = { kind: "audacity", labels, index: 1 };
        expect(await problemsOf(set)).toEqual([
          `clips[1] (human-1): the label file ${labels} is not the label file of fixtures/talk.wav`,
        ]);
      },
    );

    it("reports an index that is not in the label file", async () => {
      const set = baseSet();
      row(set, "clips", 1).source = { kind: "audacity", labels: "fixtures/talk.labels.txt", index: 3 };
      expect(await problemsOf(set)).toEqual([
        "clips[1] (human-1): the label file fixtures/talk.labels.txt has no label with index 3",
      ]);
    });
  });

  describe("check 7: audacity range and text", () => {
    it("reports a segment that is not the label range", async () => {
      const set = baseSet();
      row(set, "clips", 1).segment = { startMs: 100, endMs: 950 };
      expect(await problemsOf(set)).toEqual([
        "clips[1] (human-1): the segment 100 to 950 ms is not the range of label 1 (100 to 900 ms)",
      ]);
    });

    it("reports an audacity clip with no segment", async () => {
      const set = baseSet();
      delete row(set, "clips", 1).segment;
      expect(await problemsOf(set)).toEqual([
        "clips[1] (human-1): an audacity clip must have the segment of its label (100 to 900 ms)",
      ]);
    });

    it("reports a text that is not the label text", async () => {
      const set = baseSet();
      row(set, "clips", 1).text = "What time is it now?";
      expect(await problemsOf(set)).toEqual([
        'clips[1] (human-1): the text is not the text of label 1: "What time is it?"',
      ]);
    });
  });

  describe("check 8: words and order IDs of the text", () => {
    it("reports a text with no words", async () => {
      const set = baseSet();
      set.roundTrip = [{ id: "rt-1", text: "?!", knownIds: [], orderId: null }];
      expect(await problemsOf(set)).toEqual(["roundTrip[0] (rt-1): the text has no words after normalization"]);
    });

    it("reports an orderId that the text does not have", async () => {
      const set = baseSet();
      row(set, "clips", 1).orderId = "1042";
      expect(await problemsOf(set)).toEqual([
        'clips[1] (human-1): the text has the order IDs [], but orderId is "1042"',
      ]);
    });
  });

  describe("check 9: noise power and round-trip IDs", () => {
    it("reports a noise segment with zero power", async () => {
      await put("fixtures/room.wav", pcmWav(new Float32Array(16000)));
      expect(await problemsOf(baseSet())).toEqual(["noise[1] (room): the noise segment has zero power"]);
    });

    it("reports a knownIds entry that is not in the text", async () => {
      const set = baseSet();
      row(set, "roundTrip", 0).knownIds = ["1042", "1089"];
      expect(await problemsOf(set)).toEqual([
        'roundTrip[0] (rt-1): knownIds has "1089", but the text does not have it',
      ]);
    });

    it("reports an orderId that is not in knownIds", async () => {
      const set = baseSet();
      row(set, "roundTrip", 0).knownIds = [];
      expect(await problemsOf(set)).toEqual(['roundTrip[0] (rt-1): orderId "1042" is not in knownIds']);
    });
  });

  describe("check 10: spoken form of the round-trip text", () => {
    it("reports a spoken form that does not give the words of the text", async () => {
      const set = baseSet();
      set.roundTrip = [{ id: "rt-1", text: "Order 1042\u00e9 is here.", knownIds: [], orderId: null }];
      expect(await problemsOf(set)).toEqual([
        'roundTrip[0] (rt-1): the spoken form "Order 1 0 4 2\u00e9 is here." does not give the words of the text',
      ]);
    });
  });

  it("lists the problems of 3 bad rows in one error", async () => {
    const set = baseSet();
    row(set, "clips", 0).source = { kind: "bench", manifest: MANIFEST, index: 2 };
    row(set, "clips", 1).source = { kind: "audacity", labels: "fixtures/talk.labels.txt", index: 3 };
    row(set, "roundTrip", 0).knownIds = [];
    await writeFile(file, JSON.stringify(set), "utf8");
    const error = await loadSpeechSet(file, root).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(SpeechSetLoadError);
    if (error instanceof SpeechSetLoadError) {
      expect(error.problems.map((problem) => problem.slice(0, problem.indexOf(":")))).toEqual([
        "clips[0] (bench-01)",
        "clips[1] (human-1)",
        "roundTrip[0] (rt-1)",
      ]);
      expect(error.message).toMatch(/^Speech set problems \(3\):/);
    }
  });
});

describe("loadSpeechSet on the speech set of the package", () => {
  let loaded: LoadedSpeechSet;

  beforeAll(async () => {
    loaded = await loadSpeechSet();
  });

  it("has 27 clips: 20 synthetic, 7 human and 6 with an order ID", () => {
    const { clips } = loaded.set;
    expect(clips).toHaveLength(27);
    expect(clips.filter((clip) => clip.speaker === "synthetic")).toHaveLength(20);
    expect(clips.filter((clip) => clip.speaker === "human")).toHaveLength(7);
    expect(clips.filter((clip) => clip.orderId !== null)).toHaveLength(6);
  });

  it("has 198 reference words after normalization", () => {
    const words = loaded.set.clips.reduce((sum, clip) => sum + normalizeTranscript(clip.text).length, 0);
    expect(words).toBe(198);
  });

  it("has 2 noise sources and 7 round-trip rows", () => {
    expect(loaded.set.noise.map((noise) => noise.id)).toEqual(["white", "room"]);
    expect(loaded.set.roundTrip).toHaveLength(7);
  });

  it("reads the segment of a human clip", async () => {
    const clip = loaded.set.clips.find((candidate) => candidate.id === "human-speech-normal-1");
    expect(clip).toBeDefined();
    if (clip !== undefined) {
      expect((await readSpeechClipSamples(loaded, clip)).length).toBe((3950 - 1619) * 16);
    }
  });

  it("reads the noise sources", async () => {
    const [white, room] = loaded.set.noise;
    expect(white?.kind).toBe("white");
    expect(room?.kind).toBe("clip");
    if (white?.kind === "white" && room !== undefined) {
      const samples = await readSpeechNoiseSamples(loaded, white);
      const expected = generateWhiteNoise(160000, 20261222);
      expect(samples.length).toBe(expected.length);
      expect(samples.every((value, index) => value === expected[index])).toBe(true);
      expect(SPEECH_WHITE_NOISE_MS * 16).toBe(160000);
      expect((await readSpeechNoiseSamples(loaded, room)).length).toBe(80000);
    }
  });
});
