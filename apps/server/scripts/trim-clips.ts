import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLIP_BYTES_PER_MS,
  measureClipSilence,
  trimClipSilence,
} from "../src/assets/clip-trim.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIPS_DIR = path.resolve(__dirname, "../src/assets/clips");

const CLIP_FILES = [
  { key: "ack", filename: "one-moment.pcm" },
  { key: "fallback", filename: "fallback.pcm" },
  { key: "goodbye", filename: "goodbye.pcm" },
] as const;

async function main(): Promise<void> {
  const report: Array<Record<string, unknown>> = [];

  for (const clip of CLIP_FILES) {
    const filePath = path.join(CLIPS_DIR, clip.filename);
    const raw = new Uint8Array(await readFile(filePath));
    const before = measureClipSilence(raw);
    const trimmed = trimClipSilence(raw);
    const after = measureClipSilence(trimmed);
    await writeFile(filePath, trimmed);

    report.push({
      key: clip.key,
      file: clip.filename,
      beforeBytes: raw.byteLength,
      beforeMs: Number((raw.byteLength / CLIP_BYTES_PER_MS).toFixed(2)),
      beforeLeadSilenceMs: Number(before.leadingSilenceMs.toFixed(2)),
      beforeTrailSilenceMs: Number(before.trailingSilenceMs.toFixed(2)),
      afterBytes: trimmed.byteLength,
      afterMs: Number((trimmed.byteLength / CLIP_BYTES_PER_MS).toFixed(2)),
      afterLeadSilenceMs: Number(after.leadingSilenceMs.toFixed(2)),
      afterTrailSilenceMs: Number(after.trailingSilenceMs.toFixed(2)),
    });
  }

  console.log("=== Offline Clip Silence Trim Report ===");
  for (const row of report) {
    console.log(JSON.stringify(row));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
