import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadHelpCorpus, type HelpCorpus } from "../src/tools/help/corpus.js";
import { MIN_USER_TEXT_MATCH, createLexicalHelpRetriever } from "../src/tools/help/lexical-retriever.js";
import { HELP_EXPECTED_NONE } from "../src/tools/help/query-set.js";
import {
  countSecondSearch,
  createHelpMatchMeter,
  secondSearchRules,
  selectSecondSearchRule,
  type PairResult,
  type RankedArticle,
  type SecondSearchCounts,
  type SecondSearchRule,
} from "./help-search/second-search.js";
import { loadHelpUserTextPairs, type HelpPairHalf, type HelpUserTextPair } from "./help-search/user-text-pairs.js";

/**
 * `pnpm -C apps/server help-second-search`: measures the rules of the second help search on the pairs of
 * user-text-pairs.json. With no option, it compares all candidate rules on the half `select`. With
 * `--held-out`, it gives only the rule of the first search and the rule of the server, on the other half.
 * It reads no `.env` file, makes no network call and writes no file.
 */

const RESULT_LIMIT = 3;
/** The live call of 2026-12-28: "How long does delivery take?". The selected rule must keep it. */
const LIVE_PAIR = "p001";
/** The label of the rule of the server code. */
export const SERVER_RULE = `score x share ${MIN_USER_TEXT_MATCH}`;

export interface RuleMeasurement {
  readonly rule: SecondSearchRule;
  /** The result of the tool: the first search, and the second search only if the first search finds nothing. */
  readonly tool: readonly PairResult[];
  readonly counts: SecondSearchCounts;
  /** The counts for each user text alone, as if the first search always finds nothing. */
  readonly alone: SecondSearchCounts;
  /** The counts of the pairs for which the first search finds nothing. */
  readonly second: SecondSearchCounts;
}

/** Measures each candidate rule on the pairs of 1 half. */
export async function measureSecondSearch(corpus: HelpCorpus, half: HelpPairHalf): Promise<readonly RuleMeasurement[]> {
  const signal = new AbortController().signal;
  const first = createLexicalHelpRetriever(corpus.articles);
  const noMinimum = createLexicalHelpRetriever(corpus.articles, { minScore: 0 });
  const measure = createHelpMatchMeter(corpus.articles);
  const inputs: { pair: HelpUserTextPair; firstGot: string[]; ranked: RankedArticle[] }[] = [];
  for (const pair of loadHelpUserTextPairs(corpus).filter((p) => p.half === half)) {
    const firstHits = await first.search(pair.query, { limit: RESULT_LIMIT, signal });
    const hits = await noMinimum.search(pair.userText, { limit: corpus.articles.length, signal });
    inputs.push({
      pair,
      firstGot: firstHits.map((hit) => hit.article.id),
      ranked: hits.map((hit) => measure(pair.userText, hit)),
    });
  }
  return secondSearchRules(first.params.minScore).map((rule) => {
    const alone = inputs.map(({ pair, ranked }) => ({
      pair,
      got: rule.keep(ranked).slice(0, RESULT_LIMIT).map((a) => a.id),
    }));
    const tool = inputs.map(({ pair, firstGot }, i) => ({ pair, got: firstGot.length > 0 ? firstGot : alone[i]!.got }));
    return {
      rule,
      tool,
      counts: countSecondSearch(tool),
      alone: countSecondSearch(alone),
      second: countSecondSearch(tool.filter((_, i) => inputs[i]!.firstGot.length === 0)),
    };
  });
}

/** The rule with the fewest wrong results that keeps the live case. The first row is the present rule. */
export function selectRow(rows: readonly RuleMeasurement[]): RuleMeasurement {
  const live = (r: RuleMeasurement): boolean =>
    r.tool.some(({ pair, got }) => pair.id === LIVE_PAIR && got.includes(pair.expected));
  return selectSecondSearchRule(rows.filter(live));
}

const counts = (c: SecondSearchCounts): string =>
  `wrong ${c.wrong} of ${c.goodN + c.noneN} (no answer: ${c.wrongNone} of ${c.noneN}), good ${c.good} of ${c.goodN}`;

function rowLines(r: RuleMeasurement): string[] {
  return [
    `${r.rule.label}: ${counts(r.counts)}`,
    `  second search only: ${counts(r.second)}`,
    `  each user text alone: ${counts(r.alone)}`,
  ];
}

function missLines(r: RuleMeasurement): string[] {
  return r.tool
    .filter(({ pair, got }) => (pair.expected === HELP_EXPECTED_NONE ? got.length > 0 : !got.includes(pair.expected)))
    .map(({ pair, got }) => `  ${pair.id} expects ${pair.expected}, gets ${got.join(", ") || "nothing"}: ${pair.query} / ${pair.userText}`);
}

async function main(argv: readonly string[]): Promise<number> {
  const options = argv.filter((arg) => arg !== "--");
  if (options.some((arg) => arg !== "--held-out")) {
    process.stderr.write("Usage: pnpm -C apps/server help-second-search [--held-out]\n");
    return 2;
  }
  const heldOut = options.length > 0;
  const rows = await measureSecondSearch(loadHelpCorpus(), heldOut ? "held-out" : "select");
  const present = rows[0]!;
  const server = rows.find((r) => r.rule.label === SERVER_RULE)!;
  const lines = [`Half ${heldOut ? "held-out" : "select"}: ${present.tool.length} pairs`];
  if (heldOut) {
    lines.push(...rowLines(present), ...rowLines(server));
  } else {
    lines.push(...rows.flatMap(rowLines), "", "The best permitted rule of each family:");
    for (const family of new Set(rows.slice(1).map((r) => r.rule.family))) {
      const best = selectRow([present, ...rows.filter((r) => r.rule.family === family)]);
      lines.push(best === present ? `${family}: no permitted rule is better` : `${family}: ${best.rule.label}: ${counts(best.counts)}`);
    }
    lines.push("", `Selected: ${selectRow(rows).rule.label}`);
  }
  lines.push("", `The misses of the rule of the server (${SERVER_RULE}):`, ...missLines(server));
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry.toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  process.exitCode = await main(process.argv.slice(2));
}
