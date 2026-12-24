import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_ERROR_CLIP_FILENAME } from "../src/adapters/clips/file.js";
import { resolveTtsVoice } from "../src/adapters/factory.js";
import { DeepgramTtsAdapter } from "../src/adapters/tts/deepgram.js";
import { trimClipSilence } from "../src/assets/clip-trim.js";
import { FALLBACK_CLIP_TEXT } from "../src/runtime/executors/store.js";
import { AGENT_ERROR_CLIP_TEXT } from "../src/runtime/fallback-clip.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, "../src/assets/clips");

export interface ClipSpec {
  readonly key: "ack" | "fallback" | "goodbye" | "fallback_error";
  readonly filename: string;
  readonly text: string;
}

export const CLIP_SPECS: readonly ClipSpec[] = [
  {
    key: "ack",
    filename: "one-moment.pcm",
    text: "One moment",
  },
  {
    key: "fallback",
    filename: "fallback.pcm",
    text: FALLBACK_CLIP_TEXT,
  },
  {
    key: "goodbye",
    filename: "goodbye.pcm",
    text: "Goodbye.",
  },
  {
    key: "fallback_error",
    filename: AGENT_ERROR_CLIP_FILENAME,
    text: AGENT_ERROR_CLIP_TEXT,
  },
];

/**
 * Selects the clips that the script makes from its command-line arguments.
 * - No argument: each clip of CLIP_SPECS.
 * - `--only <key>`: only the clip with that key.
 * Each other argument throws an Error that gives the valid keys.
 */
export function selectClipSpecs(argv: readonly string[]): readonly ClipSpec[] {
  const validKeys = CLIP_SPECS.map((spec) => spec.key).join(", ");
  if (argv.length === 0) {
    return CLIP_SPECS;
  }
  if (argv.length === 2 && argv[0] === "--only") {
    const spec = CLIP_SPECS.find((s) => s.key === argv[1]);
    if (spec !== undefined) {
      return [spec];
    }
    throw new Error(
      `Unknown clip key "${argv[1]}". Valid keys: ${validKeys}.`,
    );
  }
  throw new Error(
    `Unknown arguments "${argv.join(" ")}". Use no argument, or --only <key>. Valid keys: ${validKeys}.`,
  );
}

/**
 * Builds the clip-generation TTS adapter using the shared TTS_VOICE config.
 */
export function createGenClipsTtsAdapter(options: {
  readonly apiKey: string;
  readonly env?: Record<string, string | undefined>;
}): DeepgramTtsAdapter {
  return new DeepgramTtsAdapter({
    apiKey: options.apiKey,
    model: resolveTtsVoice(options.env),
    pingIntervalMs: 0,
  });
}

async function main(): Promise<void> {
  const specs = selectClipSpecs(process.argv.slice(2));
  const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
  if (!apiKey) {
    console.error("Missing required environment variable: DEEPGRAM_API_KEY");
    process.exit(1);
  }

  await mkdir(OUT_DIR, { recursive: true });

  const adapter = createGenClipsTtsAdapter({ apiKey, env: process.env });
  const session = await adapter.open({
    sampleRate: 24000,
    channels: 1,
    encoding: "linear16",
  });

  const summary: Record<string, { readonly bytes: number; readonly ms: number }> = {};

  try {
    let turnId = 1;
    for (const spec of specs) {
      const turn = session.startTurn(turnId, new AbortController().signal);
      turnId += 1;

      const chunks: Buffer[] = [];
      const reader = (async () => {
        for await (const chunk of turn.audio) {
          if (chunk.type === "audio" && chunk.pcm24k) {
            chunks.push(Buffer.from(chunk.pcm24k));
          }
        }
      })();

      turn.push(spec.text);
      turn.end();
      await reader;

      const rawPcm = Buffer.concat(chunks);
      const pcm = trimClipSilence(rawPcm);
      const outPath = path.join(OUT_DIR, spec.filename);
      await writeFile(outPath, pcm);
      summary[spec.key] = {
        bytes: pcm.byteLength,
        ms: Number((pcm.byteLength / 48).toFixed(1)),
      };
    }
  } finally {
    await session.close();
  }

  console.log("=== Generated Clip Byte Sizes (24 kHz mono PCM16LE) ===");
  console.log(JSON.stringify(summary, null, 2));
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
