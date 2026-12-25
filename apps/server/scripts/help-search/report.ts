/**
 * The pure part of `pnpm -C apps/server help-search-report`: the hit rule, the
 * counts, the time summary and the text of docs/help-search-report.md.
 * This module has no I/O and no clock. The command gives it the results and the samples.
 */

/** The `expected` value of a query that no article answers. Equal to HELP_EXPECTED_NONE of query-set.ts. */
const EXPECTED_NONE = "none";

export interface HelpQueryScore {
  readonly hitAt1: boolean;
  readonly hitAt3: boolean;
}

/**
 * The hit rule. `expected` is an article id: a hit at 1 if the first result is that
 * article, a hit at 3 if the article is in the first 3 results.
 * `expected` is 'none': a hit at 1 and at 3 only if there is no result.
 */
export function scoreHelpQuery(expected: string, got: readonly string[]): HelpQueryScore {
  if (expected === EXPECTED_NONE) {
    const empty = got.length === 0;
    return { hitAt1: empty, hitAt3: empty };
  }
  return { hitAt1: got[0] === expected, hitAt3: got.slice(0, 3).includes(expected) };
}

export interface HitCount {
  readonly hits: number;
  readonly n: number;
}

/** '85.0 % (34 of 40)', with 1 decimal place. n = 0 gives 'n/a (0 of 0)'. */
export function formatHitRate(count: HitCount): string {
  if (count.n === 0) return `n/a (${count.hits} of ${count.n})`;
  return `${((100 * count.hits) / count.n).toFixed(1)} % (${count.hits} of ${count.n})`;
}

export interface HelpTimeSummary {
  readonly medianMs: number | null;
  readonly p90Ms: number | null;
  readonly n: number;
}

/** Nearest-rank method: the item at index ceil(p / 100 * n) - 1 of the sorted samples. */
function nearestRank(sorted: readonly number[], p: number): number {
  const index = Math.max(0, Math.ceil((p * sorted.length) / 100) - 1);
  return sorted[index] as number;
}

/** The median and the p90 of the samples, with the nearest-rank method. No sample gives null, null and 0. */
export function summarizeHelpTimes(samplesMs: readonly number[]): HelpTimeSummary {
  if (samplesMs.length === 0) return { medianMs: null, p90Ms: null, n: 0 };
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return { medianMs: nearestRank(sorted, 50), p90Ms: nearestRank(sorted, 90), n: sorted.length };
}

/** 3 decimal places, for example '0.012'. null gives 'n/a'. */
export function formatHelpMs(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(3);
}

/** The result of the retriever for one query of the query set. */
export interface HelpQueryResult {
  readonly id: string;
  readonly expected: string;
  /** The article ids that the retriever gave, with the best article first. */
  readonly got: readonly string[];
}

/** One query that is not a hit at 1. */
export interface HelpMiss {
  readonly id: string;
  readonly expected: string;
  readonly got: readonly string[];
}

export interface HelpHitSummary {
  readonly allAt1: HitCount;
  readonly allAt3: HitCount;
  readonly articleAt1: HitCount;
  readonly articleAt3: HitCount;
  /** For a query that expects 'none', a hit at 1 and a hit at 3 are the same. */
  readonly none: HitCount;
  readonly misses: readonly HelpMiss[];
}

/** Applies the hit rule to each result and counts the hits. */
export function summarizeHelpHits(results: readonly HelpQueryResult[]): HelpHitSummary {
  let at1 = 0;
  let at3 = 0;
  let articleAt1 = 0;
  let articleAt3 = 0;
  let articleN = 0;
  let none = 0;
  let noneN = 0;
  const misses: HelpMiss[] = [];
  for (const r of results) {
    const s = scoreHelpQuery(r.expected, r.got);
    if (s.hitAt1) at1 += 1;
    if (s.hitAt3) at3 += 1;
    if (r.expected === EXPECTED_NONE) {
      noneN += 1;
      if (s.hitAt1) none += 1;
    } else {
      articleN += 1;
      if (s.hitAt1) articleAt1 += 1;
      if (s.hitAt3) articleAt3 += 1;
    }
    if (!s.hitAt1) misses.push({ id: r.id, expected: r.expected, got: [...r.got] });
  }
  const n = results.length;
  return {
    allAt1: { hits: at1, n },
    allAt3: { hits: at3, n },
    articleAt1: { hits: articleAt1, n: articleN },
    articleAt3: { hits: articleAt3, n: articleN },
    none: { hits: none, n: noneN },
    misses,
  };
}

export interface HelpRetrieverInfo {
  readonly name: string;
  readonly k1: number;
  readonly b: number;
  readonly titleWeight: number;
  readonly minScore: number;
}

export interface HelpSearchReportInput {
  /** The corpus file, relative to the repo root, with forward slashes. */
  readonly corpusFile: string;
  /** The query set file, relative to the repo root, with forward slashes. */
  readonly queryFile: string;
  readonly articleCount: number;
  readonly queryCount: number;
  readonly retriever: HelpRetrieverInfo;
  readonly hits: HelpHitSummary;
  readonly time: HelpTimeSummary;
  /** The number of rounds with measurement. */
  readonly repeats: number;
  /** YYYY-MM-DD. */
  readonly date: string;
  /** 1 line of text about the machine. */
  readonly machine: string;
}

/** The 6 result lines of the command, each with a line feed at the end. */
export function renderHelpSearchSummary(input: HelpSearchReportInput): string {
  const h = input.hits;
  const lines = [
    `Help search: ${input.articleCount} articles, ${input.queryCount} queries (${h.articleAt1.n} expect an article, ${h.none.n} expect none), retriever ${input.retriever.name}`,
    `Hit rate at 1: ${formatHitRate(h.allAt1)}, n = ${h.allAt1.n} queries`,
    `Hit rate at 3: ${formatHitRate(h.allAt3)}, n = ${h.allAt3.n} queries`,
    `Queries that expect an article: hit rate at 1 ${formatHitRate(h.articleAt1)}, hit rate at 3 ${formatHitRate(h.articleAt3)}, n = ${h.articleAt1.n} queries`,
    `Queries that expect none: hit rate ${formatHitRate(h.none)}, n = ${h.none.n} queries`,
    `Retrieval time: median ${formatHelpMs(input.time.medianMs)} ms, p90 ${formatHelpMs(input.time.p90Ms)} ms, n = ${input.time.n} searches`,
  ];
  return lines.map((line) => `${line}\n`).join("");
}

/** The text of docs/help-search-report.md (LF, with 1 line feed at the end). */
export function renderHelpSearchReport(input: HelpSearchReportInput): string {
  const h = input.hits;
  const r = input.retriever;
  const lines: string[] = [
    "# Help search report",
    "",
    "This file is generated. Do not edit it by hand.",
    "To make it again, run `pnpm -C apps/server help-search-report` with the option `--write`.",
    "The help articles and the queries are demo data. They are not the policy of a real shop.",
    "",
    "This report gives the hit rate and the retrieval time of the help retriever on the labeled query set.",
    "",
    "## Data",
    "",
    `- Corpus: \`${input.corpusFile}\`, ${input.articleCount} articles.`,
    `- Query set: \`${input.queryFile}\`, ${input.queryCount} queries. ${h.articleAt1.n} queries expect an article, and ${h.none.n} queries expect \`none\`.`,
    `- Retriever: \`${r.name}\`, k1 = ${r.k1}, b = ${r.b}, title weight = ${r.titleWeight}, minimum score = ${r.minScore}. It uses no model and no network.`,
    "",
    "## Hit rate",
    "",
    "The retriever gives a maximum of 3 articles for each query.",
    "A query that expects an article is a hit at 1 if the first result is that article.",
    "It is a hit at 3 if that article is in the first 3 results.",
    "A query that expects `none` is a hit at 1 and at 3 only if the retriever gives no result.",
    "",
    "| Queries | Hit rate at 1 | Hit rate at 3 | n |",
    "| --- | ---: | ---: | ---: |",
    `| All | ${formatHitRate(h.allAt1)} | ${formatHitRate(h.allAt3)} | ${h.allAt1.n} |`,
    `| Expect an article | ${formatHitRate(h.articleAt1)} | ${formatHitRate(h.articleAt3)} | ${h.articleAt1.n} |`,
    `| Expect \`none\` | ${formatHitRate(h.none)} | ${formatHitRate(h.none)} | ${h.none.n} |`,
    "",
    "## Misses at 1",
    "",
  ];
  if (h.misses.length === 0) {
    lines.push("No query is a miss at 1.");
  } else {
    lines.push(
      "Each query in this table is not a hit at 1.",
      "",
      "| Query id | Expected | First 3 results |",
      "| --- | --- | --- |",
    );
    for (const miss of h.misses) {
      const got = miss.got.length === 0 ? "no result" : miss.got.slice(0, 3).join(", ");
      lines.push(`| ${miss.id} | ${miss.expected} | ${got} |`);
    }
  }
  lines.push(
    "",
    "## Retrieval time",
    "",
    "| Median (ms) | p90 (ms) | n (searches) |",
    "| ---: | ---: | ---: |",
    `| ${formatHelpMs(input.time.medianMs)} | ${formatHelpMs(input.time.p90Ms)} | ${input.time.n} |`,
    "",
    `- Run date: ${input.date}.`,
    `- Machine: ${input.machine}.`,
    "",
    "One sample is the time of 1 awaited search for 1 query, with a limit of 3 results.",
    "First, the command does 1 round through all queries with no measurement.",
    `Then it does ${input.repeats} rounds with measurement, so n is ${input.queryCount} queries times ${input.repeats} rounds.`,
    "The median and the p90 use the nearest-rank method on the sorted samples.",
    "",
    "## Limits",
    "",
    "- The roadmap gives no target value for these numbers, so this report gives none.",
    "- One agent wrote the articles, the queries and the retriever, so the query set is not an independent test.",
    "- The minimum score of the retriever was selected with this query set.",
    "- The time is the time of the retriever only.",
    "- A turn that calls `search_help` also makes a second LLM request, and this report does not measure it.",
  );
  return `${lines.join("\n")}\n`;
}
