import { tokenizeHelpText } from "../../src/tools/help/lexical-retriever.js";
import type { HelpArticle } from "../../src/tools/help/corpus.js";
import { HELP_EXPECTED_NONE } from "../../src/tools/help/query-set.js";
import type { HelpUserTextPair } from "./user-text-pairs.js";

/**
 * The pure part of `pnpm -C apps/server help-second-search`: the candidate rules of the
 * second help search, the counts and the selection. No I/O and no clock.
 */

/** 1 article of a search with no minimum score, with the values that the candidate rules use. */
export interface RankedArticle {
  readonly id: string;
  readonly score: number;
  /** The share of the different words of the user text that the article has, from 0 to 1. */
  readonly share: number;
  /** As `share`, but each word has its BM25 weight, so a rare or unknown word counts more. */
  readonly weightedShare: number;
  /** The number of different words of the user text that are in the title. */
  readonly titleWords: number;
}

export interface SecondSearchRule {
  readonly family: string;
  readonly label: string;
  /** Gives the articles of the result. The input has all articles, the best score first. */
  readonly keep: (ranked: readonly RankedArticle[]) => readonly RankedArticle[];
}

/** Computes the values of the candidate rules for the articles of 1 user text. */
export function createHelpMatchMeter(
  articles: readonly HelpArticle[],
): (userText: string, hit: { readonly article: HelpArticle; readonly score: number }) => RankedArticle {
  const words = new Map(
    articles.map((a) => [a.id, { all: new Set(tokenizeHelpText(`${a.title} ${a.body}`)), title: new Set(tokenizeHelpText(a.title)) }]),
  );
  const weight = (word: string): number => {
    const df = [...words.values()].filter((w) => w.all.has(word)).length;
    return Math.log(1 + (articles.length - df + 0.5) / (df + 0.5));
  };
  return (userText, { article, score }) => {
    const query = [...new Set(tokenizeHelpText(userText))];
    const { all, title } = words.get(article.id)!;
    const sum = (list: readonly string[]): number => list.reduce((total, word) => total + weight(word), 0);
    const matched = query.filter((word) => all.has(word));
    return {
      id: article.id,
      score,
      share: query.length === 0 ? 0 : matched.length / query.length,
      weightedShare: query.length === 0 ? 0 : sum(matched) / sum(query),
      titleWords: query.filter((word) => title.has(word)).length,
    };
  };
}

const SHARES = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];

/**
 * The candidate rules. The first rule is the rule of the first search. The families `score x share` and
 * `score x weighted share` came after the first results of the half `select`. The held-out half had no run then.
 */
export function secondSearchRules(minScore: number): readonly SecondSearchRule[] {
  const each = (family: string, label: string, ok: (a: RankedArticle) => boolean): SecondSearchRule => ({
    family,
    label,
    keep: (ranked) => ranked.filter((a) => a.score >= minScore && ok(a)),
  });
  return [
    each("present", `score ${minScore}`, () => true),
    ...[3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8].map((min) => each("minimum score", `score ${min}`, (a) => a.score >= min)),
    ...SHARES.map((min) => each("share of the words", `share ${min}`, (a) => a.share >= min)),
    ...SHARES.map((min) => each("weighted share", `weighted share ${min}`, (a) => a.weightedShare >= min)),
    ...[1, 1.5, 2, 2.5, 3, 3.5, 4].map((min) => each("score x share", `score x share ${min}`, (a) => a.score * a.share >= min)),
    ...[1, 1.5, 2, 2.5, 3, 3.5, 4].map((min) =>
      each("score x weighted share", `score x weighted share ${min}`, (a) => a.score * a.weightedShare >= min),
    ),
    ...[1, 2].map((min) => each("title words", `title words ${min}`, (a) => a.titleWords >= min)),
    ...[0.5, 1, 1.5, 2, 2.5, 3].map((min): SecondSearchRule => ({
      family: "margin",
      label: `margin ${min}`,
      keep: (ranked) =>
        (ranked[0]?.score ?? 0) - (ranked[1]?.score ?? 0) >= min ? ranked.filter((a) => a.score >= minScore) : [],
    })),
    ...SHARES.map((min) => each("title word and share", `title words 1, share ${min}`, (a) => a.titleWords >= 1 && a.share >= min)),
    ...SHARES.map((min) =>
      each("title word and weighted share", `title words 1, weighted share ${min}`, (a) => a.titleWords >= 1 && a.weightedShare >= min),
    ),
  ];
}

export interface SecondSearchCounts {
  /** Pairs with an article: the result has the expected article. */
  readonly good: number;
  readonly goodN: number;
  /** All pairs: the result has 1 or more articles, but not the expected article. */
  readonly wrong: number;
  /** The part of `wrong` for the pairs that no article answers. */
  readonly wrongNone: number;
  readonly noneN: number;
}

export interface PairResult {
  readonly pair: HelpUserTextPair;
  /** The article ids of the result, a maximum of 3. */
  readonly got: readonly string[];
}

export function countSecondSearch(results: readonly PairResult[]): SecondSearchCounts {
  const none = results.filter((r) => r.pair.expected === HELP_EXPECTED_NONE);
  const good = results.filter((r) => r.got.includes(r.pair.expected)).length;
  const wrong = (list: readonly PairResult[]): number =>
    list.filter((r) => r.got.length > 0 && !r.got.includes(r.pair.expected)).length;
  return { good, goodN: results.length - none.length, wrong: wrong(results), wrongNone: wrong(none), noneN: none.length };
}

/**
 * The selection criterion: the fewest wrong results, with a loss of at most 1 good pair in 20 against the
 * first row. Equal: the most good pairs, then the first rule of the list.
 */
export function selectSecondSearchRule<T extends { readonly counts: SecondSearchCounts }>(rows: readonly T[]): T {
  const present = rows[0]!;
  const permitted = rows.filter((r) => (present.counts.good - r.counts.good) * 20 <= present.counts.good);
  return permitted.reduce((best, r) => {
    const { wrong, good } = r.counts;
    const better = wrong < best.counts.wrong || (wrong === best.counts.wrong && good > best.counts.good);
    return better ? r : best;
  }, present);
}
