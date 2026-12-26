import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readRecording, type Recording } from "../replay/recording-store.js";
import { promptSizeReport } from "./measure.js";

// Prints the request-size report of the conversation recordings. No key, no network, no file write.
const RECORDINGS_DIR = fileURLToPath(new URL("../../recordings/conversation", import.meta.url));

async function main(): Promise<number> {
  const names = readdirSync(RECORDINGS_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const recordings: Recording[] = [];
  for (const name of names) {
    const recording = await readRecording(path.join(RECORDINGS_DIR, name));
    if (recording === null) {
      throw new Error(`The recording ${name} does not exist.`);
    }
    recordings.push(recording);
  }
  process.stdout.write(`${promptSizeReport(recordings).join("\n")}\n`);
  return 0;
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
