import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createResampler,
  encodePcm16Wav,
  float32ToInt16,
  pcm16LeBytesToFloat32,
} from "@amadeus/audio";
import { z } from "zod";
import { resolveTtsVoice } from "../src/adapters/factory.js";
import { DeepgramTtsAdapter } from "../src/adapters/tts/deepgram.js";
import { trimClipSilence } from "../src/assets/clip-trim.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
export const DEFAULT_BENCH_FIXTURE_DIR = path.join(
  REPO_ROOT,
  "fixtures/audio/bench-20turns",
);

export const DEFAULT_BENCH_USER_VOICE = "aura-2-apollo-en";
export const BENCH_TARGET_SAMPLE_RATE = 16_000;
export const BENCH_TTS_SAMPLE_RATE = 24_000;
export const BENCH_LEAD_SILENCE_MS = 2_000;
export const PLAIN_TURN_GAP_MS = 12_000;
export const TOOL_TURN_GAP_MS = 15_000;

export type BenchTurnClass = "plain" | "tool";

export interface BenchLineSpec {
  readonly index: number;
  readonly text: string;
  readonly synthesisText: string;
  readonly expectedClass: BenchTurnClass;
  readonly expectedOrderId: string | null;
  readonly gapAfterMs: number;
}

export const BENCH_LINES: readonly BenchLineSpec[] = [
  {
    index: 1,
    text: "Hi, can you check the status of order 1042?",
    synthesisText: "Hi, can you check the status of order 1 0 4 2?",
    expectedClass: "tool",
    expectedOrderId: "1042",
    gapAfterMs: TOOL_TURN_GAP_MS,
  },
  {
    index: 2,
    text: "What item is inside that box?",
    synthesisText: "What item is inside that box?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 3,
    text: "What time is it right now?",
    synthesisText: "What time is it right now?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 4,
    text: "Can you also check the status of order 1089?",
    synthesisText: "Can you also check the status of order 1 0 8 9?",
    expectedClass: "tool",
    expectedOrderId: "1089",
    gapAfterMs: TOOL_TURN_GAP_MS,
  },
  {
    index: 5,
    text: "Which carrier handled that one?",
    synthesisText: "Which carrier handled that one?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 6,
    text: "What day of the week is it today?",
    synthesisText: "What day of the week is it today?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 7,
    text: "How is your day going so far?",
    synthesisText: "How is your day going so far?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 8,
    text: "Can you check the status of order 451289?",
    synthesisText: "Can you check the status of order 4 5 1 2 8 9?",
    expectedClass: "tool",
    expectedOrderId: "451289",
    gapAfterMs: TOOL_TURN_GAP_MS,
  },
  {
    index: 9,
    text: "What item did I buy in that one?",
    synthesisText: "What item did I buy in that one?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 10,
    text: "How do I reach support if something arrives damaged?",
    synthesisText: "How do I reach support if something arrives damaged?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 11,
    text: "Could you tell me the current local time again?",
    synthesisText: "Could you tell me the current local time again?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 12,
    text: "I appreciate how quick and clear you are.",
    synthesisText: "I appreciate how quick and clear you are.",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 13,
    text: "Can you check order 1042 again for any new update?",
    synthesisText: "Can you check order 1 0 4 2 again for any new update?",
    expectedClass: "tool",
    expectedOrderId: "1042",
    gapAfterMs: TOOL_TURN_GAP_MS,
  },
  {
    index: 14,
    text: "Does BlueDart usually send a message before they show up?",
    synthesisText: "Does BlueDart usually send a message before they show up?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 15,
    text: "What is today's full date?",
    synthesisText: "What is today's full date?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 16,
    text: "I am traveling next week, so I am glad to plan ahead.",
    synthesisText: "I am traveling next week, so I am glad to plan ahead.",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 17,
    text: "How long have you been helping customers like me?",
    synthesisText: "How long have you been helping customers like me?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 18,
    text: "And that one is still scheduled for Friday, right?",
    synthesisText: "And that one is still scheduled for Friday, right?",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 19,
    text: "Awesome, that really helps me organize my week.",
    synthesisText: "Awesome, that really helps me organize my week.",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
  {
    index: 20,
    text: "Thanks for all your help today, that covers everything I needed.",
    synthesisText:
      "Thanks for all your help today, that covers everything I needed.",
    expectedClass: "plain",
    expectedOrderId: null,
    gapAfterMs: PLAIN_TURN_GAP_MS,
  },
];

export const BenchManifestClipSchema = z.object({
  index: z.number().int().positive(),
  file: z.string().min(1),
  text: z.string().min(1),
  synthesisText: z.string().min(1),
  expectedClass: z.enum(["plain", "tool"]),
  expectedOrderId: z.string().min(1).nullable(),
  gapAfterMs: z.number().int().positive(),
  durationMs: z.number().positive(),
});

export const BenchManifestSchema = z.object({
  version: z.literal(1),
  voice: z.string().min(1),
  agentVoice: z.string().min(1),
  sampleRate: z.literal(BENCH_TARGET_SAMPLE_RATE),
  channels: z.literal(1),
  encoding: z.literal("pcm16le"),
  leadSilenceMs: z.number().int().nonnegative(),
  clips: z.array(BenchManifestClipSchema).length(20),
});

export type BenchManifestClip = z.infer<typeof BenchManifestClipSchema>;
export type BenchManifest = z.infer<typeof BenchManifestSchema>;

function padLineIndex(index: number): string {
  return String(index).padStart(2, "0");
}

/**
 * Downsamples 24 kHz mono PCM16LE bytes to trimmed 16 kHz mono Int16 samples.
 */
export function convertPcm24kToTrimmed16kSamples(
  pcm24k: Uint8Array,
): Int16Array {
  const evenBytes = pcm24k.byteLength & ~1;
  const trimmed24k = trimClipSilence(pcm24k.subarray(0, evenBytes), {
    sampleRate: BENCH_TTS_SAMPLE_RATE,
  });
  if (trimmed24k.byteLength === 0) {
    return new Int16Array(0);
  }

  const float24k = pcm16LeBytesToFloat32(trimmed24k);
  const padSamples24k = 96;
  const padded24k = new Float32Array(float24k.length + padSamples24k);
  padded24k.set(float24k, 0);

  const resampler = createResampler({
    inputRate: BENCH_TTS_SAMPLE_RATE,
    outputRate: BENCH_TARGET_SAMPLE_RATE,
  });
  const float16k = resampler.process(padded24k);
  const int16k = float32ToInt16(float16k);

  const raw16kBytes = new Uint8Array(int16k.length * 2);
  const view = new DataView(raw16kBytes.buffer);
  for (let i = 0; i < int16k.length; i += 1) {
    view.setInt16(i * 2, int16k[i] ?? 0, true);
  }

  const trimmed16kBytes = trimClipSilence(raw16kBytes, {
    sampleRate: BENCH_TARGET_SAMPLE_RATE,
  });
  const outSamples = new Int16Array(trimmed16kBytes.byteLength / 2);
  const outView = new DataView(
    trimmed16kBytes.buffer,
    trimmed16kBytes.byteOffset,
    trimmed16kBytes.byteLength,
  );
  for (let i = 0; i < outSamples.length; i += 1) {
    outSamples[i] = outView.getInt16(i * 2, true);
  }
  return outSamples;
}

export async function generateBenchFixture(options: {
  readonly synthesize24kPcm: (text: string, turnId: number) => Promise<Uint8Array>;
  readonly outDir?: string;
  readonly userVoice?: string;
  readonly agentVoice?: string;
  readonly lines?: readonly BenchLineSpec[];
}): Promise<BenchManifest> {
  const outDir = options.outDir ?? DEFAULT_BENCH_FIXTURE_DIR;
  const userVoice = options.userVoice ?? DEFAULT_BENCH_USER_VOICE;
  const agentVoice = options.agentVoice ?? resolveTtsVoice(process.env);
  const lines = options.lines ?? BENCH_LINES;

  if (userVoice === agentVoice) {
    throw new Error(
      `Fixture userVoice (${userVoice}) must differ from agentVoice (${agentVoice})`,
    );
  }

  await mkdir(outDir, { recursive: true });

  const clips: BenchManifestClip[] = [];
  for (const spec of lines) {
    const raw24k = await options.synthesize24kPcm(spec.synthesisText, spec.index);
    const samples16k = convertPcm24kToTrimmed16kSamples(raw24k);
    if (samples16k.length === 0) {
      throw new Error(`Line ${spec.index} synthesized to empty audio`);
    }

    const file = `line-${padLineIndex(spec.index)}.wav`;
    const wavBytes = encodePcm16Wav(samples16k, BENCH_TARGET_SAMPLE_RATE, 1);
    await writeFile(path.join(outDir, file), wavBytes);

    const durationMs = Number(
      ((samples16k.length / BENCH_TARGET_SAMPLE_RATE) * 1000).toFixed(1),
    );
    clips.push({
      index: spec.index,
      file,
      text: spec.text,
      synthesisText: spec.synthesisText,
      expectedClass: spec.expectedClass,
      expectedOrderId: spec.expectedOrderId,
      gapAfterMs: spec.gapAfterMs,
      durationMs,
    });
  }

  const manifest: BenchManifest = {
    version: 1,
    voice: userVoice,
    agentVoice,
    sampleRate: BENCH_TARGET_SAMPLE_RATE,
    channels: 1,
    encoding: "pcm16le",
    leadSilenceMs: BENCH_LEAD_SILENCE_MS,
    clips,
  };

  BenchManifestSchema.parse(manifest);
  await writeFile(
    path.join(outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  return manifest;
}

function parseArgs(argv: readonly string[]): {
  readonly userVoice: string;
  readonly outDir: string;
} {
  let userVoice = DEFAULT_BENCH_USER_VOICE;
  let outDir = DEFAULT_BENCH_FIXTURE_DIR;
  for (const arg of argv) {
    if (arg.startsWith("--voice=")) {
      userVoice = arg.slice("--voice=".length).trim() || DEFAULT_BENCH_USER_VOICE;
    } else if (arg.startsWith("--out-dir=")) {
      const raw = arg.slice("--out-dir=".length).trim();
      if (raw.length > 0) {
        outDir = path.resolve(raw);
      }
    }
  }
  return { userVoice, outDir };
}

async function main(): Promise<void> {
  const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
  if (!apiKey) {
    console.error("Missing required environment variable: DEEPGRAM_API_KEY");
    process.exit(1);
  }

  const { userVoice, outDir } = parseArgs(process.argv.slice(2));
  const agentVoice = resolveTtsVoice(process.env);
  if (userVoice === agentVoice) {
    throw new Error(
      `User fixture voice (${userVoice}) must differ from agent voice (${agentVoice})`,
    );
  }

  const adapter = new DeepgramTtsAdapter({
    apiKey,
    model: userVoice,
    pingIntervalMs: 0,
  });
  const session = await adapter.open({
    sampleRate: BENCH_TTS_SAMPLE_RATE,
    channels: 1,
    encoding: "linear16",
  });

  try {
    const manifest = await generateBenchFixture({
      outDir,
      userVoice,
      agentVoice,
      synthesize24kPcm: async (text, turnId) => {
        const turn = session.startTurn(turnId, new AbortController().signal);
        const chunks: Buffer[] = [];
        const reader = (async () => {
          for await (const chunk of turn.audio) {
            if (chunk.type === "audio" && chunk.pcm24k) {
              chunks.push(Buffer.from(chunk.pcm24k));
            }
          }
        })();
        turn.push(text);
        turn.end();
        await reader;
        return Buffer.concat(chunks);
      },
    });

    const totalSpeechSec = manifest.clips.reduce(
      (sum, c) => sum + c.durationMs / 1000,
      0,
    );
    const totalGapSec =
      (manifest.leadSilenceMs +
        manifest.clips.reduce((sum, c) => sum + c.gapAfterMs, 0)) /
      1000;
    console.log("=== Generated 20-Turn Bench Fixture ===");
    console.log(`Directory:   ${outDir}`);
    console.log(`User voice:  ${manifest.voice}`);
    console.log(`Agent voice: ${manifest.agentVoice}`);
    console.log(`Clips:       ${manifest.clips.length}`);
    console.log(`Speech sec:  ${totalSpeechSec.toFixed(1)} s`);
    console.log(`Total sec:   ${(totalSpeechSec + totalGapSec).toFixed(1)} s`);
  } finally {
    await session.close();
  }
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain =
  process.platform === "win32"
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
