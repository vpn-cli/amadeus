// The score run of the spike. Script: `pnpm -C spikes/smart-turn start` (no argument).
// It scores each labeled pause and each turn end of packages/evals/turn-taking/clips.json,
// and writes 4 scores files and results.md below spikes/smart-turn/out/ (not in git).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { dirname, join, resolve } from "node:path";
import { ensureModel, sha256Hex } from "./download-model.js";
import { DEFAULT_MODEL_PATH, SMART_TURN_MODEL_FILE } from "./model.js";
import { pointsOfSet } from "./points.js";
import { resultsText, scoreSet, scoresFileText, type ModelInfo } from "./score.js";
import { parsePcm16Wav } from "./wav.js";

/** The repo root, from the location of this file (not from the current folder). */
const REPO_ROOT = resolve(import.meta.dirname, "../..");
const MANIFEST = join(REPO_ROOT, "packages/evals/turn-taking/clips.json");
const OUT_DIR = dirname(DEFAULT_MODEL_PATH);

async function main(): Promise<void> {
  // The model first: if the download is refused, the run stops before it writes a file.
  const modelPath = await ensureModel(DEFAULT_MODEL_PATH);
  const model: ModelInfo = { file: SMART_TURN_MODEL_FILE, sha256: sha256Hex(new Uint8Array(await readFile(modelPath))) };

  const manifest = await readFile(MANIFEST, "utf8");
  const wavs = (JSON.parse(manifest) as { clips: { wav: string }[] }).clips.map((clip) => clip.wav);
  const labels = new Map<string, string>();
  const samples = new Map<string, Int16Array>();
  for (const wav of wavs) {
    labels.set(wav, await readFile(join(REPO_ROOT, wav.replace(/\.wav$/, ".labels.txt")), "utf8"));
    samples.set(wav, parsePcm16Wav(new Uint8Array(await readFile(join(REPO_ROOT, wav)))).samples);
  }
  const fromMap = <T>(map: Map<string, T>, wav: string): T => {
    const value = map.get(wav);
    if (value === undefined) throw new Error(`No data for ${wav}.`);
    return value;
  };
  const points = pointsOfSet(manifest, (wav) => fromMap(labels, wav));

  // Load the runtime only here, after the model check.
  const { createSmartTurnSession } = await import("./smart-turn.js");
  const session = await createSmartTurnSession(modelPath);
  let run;
  try {
    run = await scoreSet(points, {
      samplesOf: (wav) => fromMap(samples, wav),
      infer: (features) => session.infer(features),
      now: () => performance.now(),
    });
  } finally {
    await session.close();
  }

  await mkdir(OUT_DIR, { recursive: true });
  for (const scores of run.windows) {
    await writeFile(join(OUT_DIR, `scores-${scores.window.id}.json`), scoresFileText(model, scores), "utf8");
  }
  const results = resultsText(model, run);
  await writeFile(join(OUT_DIR, "results.md"), results, "utf8");
  process.stdout.write(results);
}

main().then(
  () => {
    process.exitCode = 0;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
