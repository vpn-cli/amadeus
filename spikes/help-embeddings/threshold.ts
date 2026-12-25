// The minimum score of a retriever, and its selection with the query set. Pure: no I/O.
// The hit rule is scoreHelpQuery of apps/server/scripts/help-search/report.ts (the rule of
// docs/help-search-report.md). A query that expects 'none' is a hit only when the result is empty,
// so a retriever needs a minimum score to give an empty result.
import { scoreHelpQuery, type HelpQueryResult } from "../../apps/server/scripts/help-search/report.js";

export interface RankedHit {
  readonly id: string;
  readonly score: number;
}

/** The first results of one query with no minimum score, the best first. */
export interface RankedQuery {
  readonly id: string;
  readonly expected: string;
  readonly ranked: readonly RankedHit[];
}

/** A list of values from start to stop (both included) with a fixed step, rounded to 6 decimal places. */
export function gridOf(start: number, stop: number, step: number): number[] {
  if (!(step > 0) || !(stop >= start)) throw new RangeError(`bad grid ${start} to ${stop}, step ${step}`);
  const count = Math.floor((stop - start) / step + 1e-9) + 1;
  return Array.from({ length: count }, (_, k) => Math.round((start + k * step) * 1e6) / 1e6);
}

/** The result of one query with a minimum score: the hits with a score of minScore or more. */
export function applyMinScore(query: RankedQuery, minScore: number): HelpQueryResult {
  return {
    id: query.id,
    expected: query.expected,
    got: query.ranked.filter((hit) => hit.score >= minScore).map((hit) => hit.id),
  };
}

export interface HitCounts {
  readonly at1: number;
  readonly at3: number;
}

export function countHits(queries: readonly RankedQuery[], minScore: number): HitCounts {
  let at1 = 0;
  let at3 = 0;
  for (const q of queries) {
    const r = applyMinScore(q, minScore);
    const s = scoreHelpQuery(r.expected, r.got);
    if (s.hitAt1) at1 += 1;
    if (s.hitAt3) at3 += 1;
  }
  return { at1, at3 };
}

/**
 * Selects a minimum score from the grid with the rule of the lexical retriever:
 * the most hits at 1, then the most hits at 3. If 2 values are equal, the lower value wins.
 */
export function selectMinScore(queries: readonly RankedQuery[], grid: readonly number[]): number {
  if (grid.length === 0) throw new RangeError("the grid is empty");
  let best = grid[0] as number;
  let bestCounts = countHits(queries, best);
  for (const value of grid.slice(1)) {
    const counts = countHits(queries, value);
    if (counts.at1 > bestCounts.at1 || (counts.at1 === bestCounts.at1 && counts.at3 > bestCounts.at3)) {
      best = value;
      bestCounts = counts;
    }
  }
  return best;
}

export interface LeaveOneOut {
  /** The result of each query with the minimum score that the other queries selected. */
  readonly results: readonly HelpQueryResult[];
  /** The selected minimum score for each query, in the sequence of the queries. */
  readonly minScores: readonly number[];
}

/**
 * Leave-one-out: for each query, select the minimum score with the other queries only,
 * then apply it to that query. The result is not selected with the query that it scores.
 */
export function leaveOneOut(queries: readonly RankedQuery[], grid: readonly number[]): LeaveOneOut {
  const results: HelpQueryResult[] = [];
  const minScores: number[] = [];
  queries.forEach((query, i) => {
    const others = queries.filter((_, j) => j !== i);
    const minScore = selectMinScore(others, grid);
    minScores.push(minScore);
    results.push(applyMinScore(query, minScore));
  });
  return { results, minScores };
}
