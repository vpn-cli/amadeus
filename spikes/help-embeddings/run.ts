// The measurement of one variant. Script: `pnpm -C spikes/help-embeddings start --variant <id> [--repeats=<n>]`.
// It uses the corpus, the query set, the lexical retriever and the hit rule of apps/server with no change.
// It makes no network call: it does not download, and fetch throws during the run.
// It writes out/results/<variant>.json (not in git). The script `report` makes out/results.md from these files.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { join, resolve } from "node:path";
import { loadHelpCorpus } from "../../apps/server/src/tools/help/corpus.js";
import { createLexicalHelpRetriever, DEFAULT_LEXICAL_PARAMS } from "../../apps/server/src/tools/help/lexical-retriever.js";
import { loadHelpQuerySet, type HelpQuery } from "../../apps/server/src/tools/help/query-set.js";
import type { HelpRetriever } from "../../apps/server/src/tools/help/retriever.js";
import { summarizeHelpHits, summarizeHelpTimes } from "../../apps/server/scripts/help-search/report.js";
import { createEmbeddingHelpRetriever } from "./embedding-retriever.js";
import { localPath, OUT_DIR, passageText, queryText, variantById, variantTexts, VARIANTS } from "./models.js";
import { compareTokens, type TokenReference } from "./parity.js";
import { hitSection, mib, renderResults, type VariantResult } from "./results.js";
import { gridOf, type RankedQuery } from "./threshold.js";
import { parseBertTokenizer } from "./tokenizer.js";

const RESULT_LIMIT = 3;
const DEFAULT_REPEATS = 50;
/** The grid of the cosine minimum score: 0.00 to 1.00, step 0.01. */
const COSINE_GRID = gridOf(0, 1, 0.01);
/** The grid of the lexical minimum score: the grid of lexical-retriever.ts (0 to 6, step 0.25). */
const LEXICAL_GRID = gridOf(0, 6, 0.25);
const REFERENCE_FILE = resolve(import.meta.dirname, "reference", "tokens-reference.json");

interface Args {
  readonly variant: string;
  readonly repeats: number;
}

function parseRunArgs(argv: readonly string[]): Args {
  const args = argv.filter((a) => a !== "--");
  let variant: string | null = null;
  let repeats = DEFAULT_REPEATS;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--variant") {
      variant = args[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith("--repeats=")) {
      const value = Number(arg.slice("--repeats=".length));
      if (!Number.isInteger(value) || value < 1 || value > 1000) throw new Error(`--repeats needs a whole number from 1 to 1000, not ${arg}`);
      repeats = value;
    } else {
      throw new Error(`Unknown argument ${arg}`);
    }
  }
  if (variant === null || variantById(variant) === undefined) {
    throw new Error(`Give --variant with one of: ${VARIANTS.map((v) => v.id).join(", ")}`);
  }
  return { variant, repeats };
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** 1 line of printable ASCII: the Node.js version, the platform, the architecture and the model of CPU 1. */
function machineLine(): string {
  const cpu = (os.cpus()[0]?.model ?? "unknown CPU").trim();
  const text = `Node.js ${process.version}, ${os.platform()}, ${os.arch()}, ${cpu}, ${os.cpus().length} logical CPUs`;
  return text.replace(/[^\x20-\x7e]/g, "?").replace(/\s+/g, " ").trim();
}

async function rankedQueries(retriever: HelpRetriever, queries: readonly HelpQuery[], signal: AbortSignal): Promise<RankedQuery[]> {
  const out: RankedQuery[] = [];
  for (const q of queries) {
    const hits = await retriever.search(q.query, { limit: RESULT_LIMIT, signal });
    out.push({ id: q.id, expected: q.expected, ranked: hits.map((h) => ({ id: h.article.id, score: h.score })) });
  }
  return out;
}

/** `repeats` rounds through all queries. One sample is the time of 1 awaited search. */
async function timeSearches(
  retriever: HelpRetriever,
  queries: readonly HelpQuery[],
  repeats: number,
  signal: AbortSignal,
  afterEach: () => void = () => {},
): Promise<number[]> {
  const samples: number[] = [];
  for (let round = 0; round < repeats; round += 1) {
    for (const q of queries) {
      const start = performance.now();
      await retriever.search(q.query, { limit: RESULT_LIMIT, signal });
      samples.push(performance.now() - start);
      afterEach();
    }
  }
  return samples;
}

async function main(): Promise<void> {
  const { variant: variantId, repeats } = parseRunArgs(process.argv.slice(2));
  const variant = variantById(variantId);
  if (variant === undefined) throw new Error(`Unknown variant ${variantId}`);
  const model = variant.model;
  // No network in the measurement: each fetch call fails.
  globalThis.fetch = (() => Promise.reject(new Error("No network call is permitted in the measurement."))) as typeof fetch;

  const corpus = loadHelpCorpus();
  const queries = loadHelpQuerySet(corpus).queries;
  const articles = corpus.articles;
  const signal = new AbortController().signal;

  // 1. The lexical retriever of the server, in the same process, before the model.
  const lexical = createLexicalHelpRetriever(articles);
  const lexicalRanked = await rankedQueries(createLexicalHelpRetriever(articles, { minScore: 0 }), queries, signal);
  const lexicalServer = await rankedQueries(lexical, queries, signal);
  const lexicalTime = summarizeHelpTimes(await timeSearches(lexical, queries, repeats, signal));

  // 2. The model files: present, with the pinned SHA-256. This script does not download.
  const onnxPath = localPath(model, model.onnx);
  const tokenizerPath = localPath(model, model.tokenizer);
  for (const [path, expected] of [
    [onnxPath, model.onnx.sha256],
    [tokenizerPath, model.tokenizer.sha256],
  ] as const) {
    let actual: string;
    try {
      actual = await sha256OfFile(path);
    } catch {
      throw new Error(`${path} is absent. Run: pnpm -C spikes/help-embeddings model --model ${model.id}`);
    }
    if (actual !== expected) throw new Error(`SHA-256 mismatch for ${path}: expected ${expected}, got ${actual}`);
  }

  // 3. The tokenizer, and its check against the reference ids of the Hugging Face tokenizers library.
  const tokenizer = parseBertTokenizer(JSON.parse(await readFile(tokenizerPath, "utf8")) as unknown);
  const reference = JSON.parse(await readFile(REFERENCE_FILE, "utf8")) as TokenReference;
  const parity = compareTokens(reference, model.tokenizer.sha256, variantTexts(variant, articles, queries), (text) =>
    tokenizer.encode(text, model.maxTokens).ids,
  );
  if (parity.problems.length > 0 || parity.compared === 0) {
    throw new Error(`The tokenizer is not equal to the reference:\n${parity.problems.join("\n")}`);
  }
  if (parity.longest > model.maxTokens) throw new Error(`A text has ${parity.longest} tokens, more than ${model.maxTokens}.`);

  // 4. The model: memory and time of each step.
  const rss = (): number => mib(process.memoryUsage().rss);
  const rssBeforeRuntimeMiB = rss();
  const { createOnnxEmbedder } = await import("./onnx-embedder.js");
  const rssAfterRuntimeMiB = rss();
  const sessionStart = performance.now();
  const embedder = await createOnnxEmbedder(model, onnxPath, tokenizer, () => performance.now());
  const sessionCreateMs = performance.now() - sessionStart;
  const rssAfterSessionMiB = rss();

  let result: VariantResult;
  try {
    const indexStart = performance.now();
    const articleVectors: Float32Array[] = [];
    for (const article of articles) articleVectors.push(await embedder.embed(passageText(article), signal));
    const indexMs = performance.now() - indexStart;
    const rssAfterIndexMiB = rss();

    const make = (minScore: number): HelpRetriever =>
      createEmbeddingHelpRetriever({
        name: variant.id,
        articles,
        articleVectors,
        queryText: (q) => queryText(variant, q),
        embed: (text, s) => embedder.embed(text, s),
        minScore,
      });
    // 1 round with no measurement and no minimum score: it gives the first 3 results and their scores.
    const ranked = await rankedQueries(make(-1), queries, signal);
    const section = hitSection(ranked, COSINE_GRID, -1);
    // The measured rounds use the minimum score that the whole query set selected.
    const inference: number[] = [];
    const searchSamples = await timeSearches(make(section.selected.minScore), queries, repeats, signal, () =>
      inference.push(embedder.lastInferenceMs),
    );
    const rssAfterQueriesMiB = rss();
    const peakRssMiB = Math.round((process.resourceUsage().maxRSS / 1024) * 10) / 10;

    result = {
      version: 1,
      variant: variant.id,
      modelName: model.name,
      licence: model.licence,
      onnxFile: `${model.repo}/${model.onnx.repoPath}`,
      onnxBytes: model.onnx.bytes,
      onnxSha256: model.onnx.sha256,
      pooling: model.pooling,
      queryPrefix: variant.queryPrefix,
      date: new Date().toISOString().slice(0, 10),
      machine: machineLine(),
      repeats,
      queryCount: queries.length,
      articleCount: articles.length,
      parity: { compared: parity.compared, longestTokens: parity.longest },
      lexical: {
        name: lexical.name,
        serverParams: {
          minScore: DEFAULT_LEXICAL_PARAMS.minScore,
          titleWeight: DEFAULT_LEXICAL_PARAMS.titleWeight,
          hits: summarizeHelpHits(lexicalServer.map((q) => ({ id: q.id, expected: q.expected, got: q.ranked.map((h) => h.id) }))),
        },
        section: hitSection(lexicalRanked, LEXICAL_GRID, 0),
        time: lexicalTime,
      },
      section,
      searchTime: summarizeHelpTimes(searchSamples),
      inferenceTime: summarizeHelpTimes(inference),
      sessionCreateMs,
      indexMs,
      memory: {
        rssBeforeRuntimeMiB,
        rssAfterRuntimeMiB,
        rssAfterSessionMiB,
        rssAfterIndexMiB,
        rssAfterQueriesMiB,
        peakRssMiB,
      },
    };
  } finally {
    await embedder.close();
  }

  const dir = join(OUT_DIR, "results");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${variant.id}.json`), `${JSON.stringify(result, null, 2)}\n`, "utf8");
  process.stdout.write(renderResults([result], queries.map((q) => q.id)));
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
