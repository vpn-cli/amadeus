// The result of one run and the text of out/results.md. Pure: no I/O and no clock.
// The hit rule, the counts and the time summary are the functions of apps/server/scripts/help-search/report.ts.
import {
  formatHelpMs,
  formatHitRate,
  summarizeHelpHits,
  type HelpHitSummary,
  type HelpQueryResult,
  type HelpTimeSummary,
} from "../../apps/server/scripts/help-search/report.js";
import { applyMinScore, leaveOneOut, selectMinScore, type RankedQuery } from "./threshold.js";

export interface HitSection {
  /** No minimum score: each query gets 3 articles. */
  readonly noMinimum: HelpHitSummary;
  /** The minimum score that the whole query set selected, and its result. */
  readonly selected: { readonly minScore: number; readonly hits: HelpHitSummary };
  /** Leave-one-out: each query is scored with a minimum score that the other queries selected. */
  readonly leaveOneOut: {
    readonly hits: HelpHitSummary;
    readonly minScoreLow: number;
    readonly minScoreHigh: number;
  };
}

/** The hit counts of a retriever, from the first results of each query with no minimum score. */
export function hitSection(queries: readonly RankedQuery[], grid: readonly number[], noMinimum: number): HitSection {
  const all = (minScore: number): HelpQueryResult[] => queries.map((q) => applyMinScore(q, minScore));
  const selectedMin = selectMinScore(queries, grid);
  const loo = leaveOneOut(queries, grid);
  return {
    noMinimum: summarizeHelpHits(all(noMinimum)),
    selected: { minScore: selectedMin, hits: summarizeHelpHits(all(selectedMin)) },
    leaveOneOut: {
      hits: summarizeHelpHits(loo.results),
      minScoreLow: Math.min(...loo.minScores),
      minScoreHigh: Math.max(...loo.minScores),
    },
  };
}

export interface LexicalResult {
  readonly name: string;
  /** The hits with the parameters of the server (DEFAULT_LEXICAL_PARAMS). */
  readonly serverParams: { readonly minScore: number; readonly titleWeight: number; readonly hits: HelpHitSummary };
  readonly section: HitSection;
  readonly time: HelpTimeSummary;
}

export interface MemoryResult {
  /** The resident set size (RSS) of the process at each step, in MiB. */
  readonly rssBeforeRuntimeMiB: number;
  readonly rssAfterRuntimeMiB: number;
  readonly rssAfterSessionMiB: number;
  readonly rssAfterIndexMiB: number;
  readonly rssAfterQueriesMiB: number;
  /** The peak RSS of the process (process.resourceUsage().maxRSS), in MiB. */
  readonly peakRssMiB: number;
}

export interface VariantResult {
  readonly version: 1;
  readonly variant: string;
  readonly modelName: string;
  readonly licence: string;
  readonly onnxFile: string;
  readonly onnxBytes: number;
  readonly onnxSha256: string;
  readonly pooling: string;
  readonly queryPrefix: string;
  readonly date: string;
  readonly machine: string;
  readonly repeats: number;
  readonly queryCount: number;
  readonly articleCount: number;
  readonly parity: { readonly compared: number; readonly longestTokens: number };
  readonly lexical: LexicalResult;
  readonly section: HitSection;
  readonly searchTime: HelpTimeSummary;
  readonly inferenceTime: HelpTimeSummary;
  readonly sessionCreateMs: number;
  readonly indexMs: number;
  readonly memory: MemoryResult;
}

export interface PairedCount {
  /** Queries that are a hit at 1 for the first retriever only. */
  readonly onlyFirst: number;
  /** Queries that are a hit at 1 for the second retriever only. */
  readonly onlySecond: number;
  readonly both: number;
  readonly neither: number;
  /** The two-sided exact McNemar p-value: a binomial test of the 2 "only" counts with p = 0.5. */
  readonly p: number;
}

/** The two-sided exact McNemar p-value for the discordant counts b and c. b + c = 0 gives 1. */
export function mcnemarExactP(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const low = Math.min(b, c);
  let term = 1;
  let sum = 0;
  for (let k = 0; k <= low; k += 1) {
    sum += term;
    term = (term * (n - k)) / (k + 1);
  }
  return Math.min(1, (2 * sum) / 2 ** n);
}

/** The paired hits at 1 of 2 retrievers on the same queries, from their misses at 1. */
export function pairedAt1(
  queryIds: readonly string[],
  firstMisses: readonly { readonly id: string }[],
  secondMisses: readonly { readonly id: string }[],
): PairedCount {
  const first = new Set(firstMisses.map((m) => m.id));
  const second = new Set(secondMisses.map((m) => m.id));
  let onlyFirst = 0;
  let onlySecond = 0;
  let both = 0;
  let neither = 0;
  for (const id of queryIds) {
    const a = !first.has(id);
    const b = !second.has(id);
    if (a && b) both += 1;
    else if (a) onlyFirst += 1;
    else if (b) onlySecond += 1;
    else neither += 1;
  }
  return { onlyFirst, onlySecond, both, neither, p: mcnemarExactP(onlyFirst, onlySecond) };
}

/** Bytes to MiB, with 1 decimal place. */
export function mib(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function minText(value: number): string {
  return value.toFixed(2);
}

function hitCells(h: HelpHitSummary): string {
  return `${formatHitRate(h.allAt1)} | ${formatHitRate(h.allAt3)} | ${formatHitRate(h.articleAt1)} | ${formatHitRate(h.articleAt3)} | ${formatHitRate(h.none)}`;
}

function rangeText(low: number, high: number): string {
  return low === high ? minText(low) : `${minText(low)} to ${minText(high)}`;
}

/**
 * The text of out/results.md for the runs, in the sequence of the array. LF, with 1 line feed at the end.
 * With the query ids, it also gives the paired comparison at 1 with the lexical retriever.
 */
export function renderResults(runs: readonly VariantResult[], queryIds: readonly string[] = []): string {
  if (runs.length === 0) return "# Help embeddings spike: results\n\nNo run.\n";
  const first = runs[0] as VariantResult;
  const lex = first.lexical;
  const lines: string[] = [
    "# Help embeddings spike: results",
    "",
    "This file is generated by `pnpm -C spikes/help-embeddings report`.",
    "",
    `- Queries: ${first.queryCount}. Articles: ${first.articleCount}.`,
    `- Runs: ${runs.map((r) => `${r.variant} (${r.date}, ${r.repeats} rounds)`).join(", ")}.`,
    `- Machine: ${first.machine}.`,
    "",
    "## Hit rate",
    "",
    "Columns: all queries at 1 and at 3, the queries that expect an article at 1 and at 3, and the queries that expect `none`.",
    "",
    "| Retriever | Minimum score | All at 1 | All at 3 | Article at 1 | Article at 3 | None |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    `| ${lex.name} | ${lex.serverParams.minScore} (server value) | ${hitCells(lex.serverParams.hits)} |`,
    `| ${lex.name} | ${lex.section.selected.minScore} (selected with all queries) | ${hitCells(lex.section.selected.hits)} |`,
    `| ${lex.name} | leave-one-out (${rangeText(lex.section.leaveOneOut.minScoreLow, lex.section.leaveOneOut.minScoreHigh)}) | ${hitCells(lex.section.leaveOneOut.hits)} |`,
  ];
  for (const r of runs) {
    const s = r.section;
    lines.push(
      `| ${r.variant} | none | ${hitCells(s.noMinimum)} |`,
      `| ${r.variant} | ${minText(s.selected.minScore)} (selected with all queries) | ${hitCells(s.selected.hits)} |`,
      `| ${r.variant} | leave-one-out (${rangeText(s.leaveOneOut.minScoreLow, s.leaveOneOut.minScoreHigh)}) | ${hitCells(s.leaveOneOut.hits)} |`,
    );
  }
  if (queryIds.length > 0) {
    lines.push(
      "",
      "## Paired comparison at 1",
      "",
      "Both retrievers use leave-one-out: no query is scored with a minimum score that it selected.",
      "The p-value is the two-sided exact McNemar test of the 2 columns with one hit only.",
      "",
      `| Variant | Hit at 1 for ${lex.name} only | Hit at 1 for the variant only | Both | Neither | p | n |`,
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const r of runs) {
      const c = pairedAt1(queryIds, r.lexical.section.leaveOneOut.hits.misses, r.section.leaveOneOut.hits.misses);
      lines.push(`| ${r.variant} | ${c.onlyFirst} | ${c.onlySecond} | ${c.both} | ${c.neither} | ${c.p.toFixed(4)} | ${queryIds.length} |`);
    }
  }
  lines.push(
    "",
    "## Time for one query",
    "",
    "One sample is the time of 1 awaited search for 1 query, with a limit of 3 results.",
    "For a model, the search includes the tokenizer, the model call, the pooling and the cosine scores.",
    "The inference column is the time of the model call (`session.run`) only.",
    "",
    "| Retriever | Search median (ms) | Search p90 (ms) | n (searches) | Inference median (ms) | Inference p90 (ms) | Added median (ms) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const r of runs) {
    lines.push(
      `| ${r.lexical.name} (run of ${r.variant}) | ${formatHelpMs(r.lexical.time.medianMs)} | ${formatHelpMs(r.lexical.time.p90Ms)} | ${r.lexical.time.n} | n/a | n/a | 0 |`,
    );
  }
  for (const r of runs) {
    const added = r.searchTime.medianMs !== null && r.lexical.time.medianMs !== null ? r.searchTime.medianMs - r.lexical.time.medianMs : null;
    lines.push(
      `| ${r.variant} | ${formatHelpMs(r.searchTime.medianMs)} | ${formatHelpMs(r.searchTime.p90Ms)} | ${r.searchTime.n} | ${formatHelpMs(r.inferenceTime.medianMs)} | ${formatHelpMs(r.inferenceTime.p90Ms)} | ${formatHelpMs(added)} |`,
    );
  }
  lines.push(
    "",
    "## Load time and memory",
    "",
    "Each value comes from 1 process run (n = 1) for each variant. RSS is the resident set size of the process.",
    "The model RSS is the RSS after the article vectors minus the RSS after the import of onnxruntime-node.",
    "",
    "| Variant | ONNX file (bytes) | Session create (ms) | Article vectors (ms, 1 run) | Runtime import RSS (MiB) | Model RSS (MiB) | Peak RSS (MiB) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const r of runs) {
    const m = r.memory;
    const runtime = Math.round((m.rssAfterRuntimeMiB - m.rssBeforeRuntimeMiB) * 10) / 10;
    const model = Math.round((m.rssAfterIndexMiB - m.rssAfterRuntimeMiB) * 10) / 10;
    lines.push(
      `| ${r.variant} | ${r.onnxBytes} | ${r.sessionCreateMs.toFixed(1)} | ${r.indexMs.toFixed(1)} | ${runtime.toFixed(1)} | ${model.toFixed(1)} | ${m.peakRssMiB.toFixed(1)} |`,
    );
  }
  lines.push("", "## Tokenizer check", "");
  for (const r of runs) {
    lines.push(
      `- ${r.variant}: ${r.parity.compared} texts have the same ids as reference/tokens-reference.json. The longest text has ${r.parity.longestTokens} tokens.`,
    );
  }
  return `${lines.join("\n")}\n`;
}
