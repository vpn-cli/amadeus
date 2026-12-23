import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodePcm16Wav, float32ToInt16 } from "@amadeus/audio";

/** A small speech set in a new temporary folder. A test loads it with `loadSpeechSet(file, root)`. */
export interface TempSpeechSet {
  /** The new folder. The paths of the set are relative to it. */
  readonly root: string;
  /** The path of speech-set.json in the folder. */
  readonly file: string;
  /** Deletes the folder. */
  cleanup(): Promise<void>;
}

const SAMPLE_RATE = 16000;

/** A 440 Hz sine with the amplitude 0.3, as mono PCM16 WAV bytes at 16 kHz. */
function sineWav(durationMs: number): Uint8Array {
  const samples = new Float32Array((durationMs * SAMPLE_RATE) / 1000);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
  }
  return encodePcm16Wav(float32ToInt16(samples), SAMPLE_RATE, 1);
}

function smallSet(): Record<string, unknown> {
  return {
    version: 1,
    sampleRate: SAMPLE_RATE,
    padMs: 250,
    snrDb: [10],
    noise: [{ id: "white", kind: "white", seed: 7 }],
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
      {
        id: "human-2",
        wav: "fixtures/talk.wav",
        segment: { startMs: 1000, endMs: 1500 },
        text: "Thanks.",
        orderId: null,
        speaker: "human",
        source: { kind: "audacity", labels: "fixtures/talk.labels.txt", index: 2 },
      },
    ],
    roundTrip: [{ id: "rt-1", text: "Order 1042 is here.", knownIds: ["1042"], orderId: "1042" }],
  };
}

/**
 * Makes the small speech set (3 clips, 1 noise source, 1 round-trip row) and its fixture files in a new
 * folder below `os.tmpdir()`. `change` can change the set object before it is written.
 */
export async function makeTempSpeechSet(change?: (set: Record<string, unknown>) => void): Promise<TempSpeechSet> {
  const root = await mkdtemp(path.join(tmpdir(), "amadeus-speech-set-"));
  const benchDir = path.join(root, "fixtures", "bench");
  await mkdir(benchDir, { recursive: true });

  await writeFile(path.join(benchDir, "line-01.wav"), sineWav(1000));
  const manifest = {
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
      },
    ],
  };
  await writeFile(path.join(benchDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  await writeFile(path.join(root, "fixtures", "talk.wav"), sineWav(2000));
  const labels = ["0.100000\t0.900000\tWhat time is it?", "1.000000\t1.500000\tThanks."].join("\n");
  await writeFile(path.join(root, "fixtures", "talk.labels.txt"), `${labels}\n`, "utf8");

  const set = smallSet();
  change?.(set);
  const file = path.join(root, "speech-set.json");
  await writeFile(file, `${JSON.stringify(set, null, 2)}\n`, "utf8");

  return {
    root,
    file,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
