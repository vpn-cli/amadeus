// Makes out/results.md from the files out/results/<variant>.json. Script: `pnpm -C spikes/help-embeddings report`.
// It runs no model and makes no network call.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadHelpCorpus } from "../../apps/server/src/tools/help/corpus.js";
import { loadHelpQuerySet } from "../../apps/server/src/tools/help/query-set.js";
import { OUT_DIR, VARIANTS } from "./models.js";
import { renderResults, type VariantResult } from "./results.js";

async function main(): Promise<void> {
  const runs: VariantResult[] = [];
  for (const variant of VARIANTS) {
    const file = join(OUT_DIR, "results", `${variant.id}.json`);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      console.error(`No result for ${variant.id}: ${file} is absent.`);
      continue;
    }
    runs.push(JSON.parse(text) as VariantResult);
  }
  const queryIds = loadHelpQuerySet(loadHelpCorpus()).queries.map((q) => q.id);
  const results = renderResults(runs, queryIds);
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
