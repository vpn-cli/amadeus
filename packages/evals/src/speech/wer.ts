import { normalizeTranscript } from "./normalize.js";

/** The counts of a word alignment of a reference and a hypothesis. */
export interface WordAlignment {
  readonly hits: number;
  readonly substitutions: number;
  readonly deletions: number;
  readonly insertions: number;
  /** N: the count of reference tokens. */
  readonly referenceWords: number;
  readonly hypothesisWords: number;
}

export interface WordErrorResult extends WordAlignment {
  /** `substitutions + deletions + insertions`. */
  readonly errors: number;
  /** `errors / referenceWords`. It can be more than 1. */
  readonly wer: number;
  readonly referenceTokens: readonly string[];
  readonly hypothesisTokens: readonly string[];
}

/**
 * Aligns two token lists with a word-level Levenshtein distance. Each edit costs 1.
 *
 * The backtrace starts at the end. For equal costs, it prefers the diagonal step
 * (hit or substitution), then a deletion, then an insertion.
 */
export function alignWords(reference: readonly string[], hypothesis: readonly string[]): WordAlignment {
  const n = reference.length;
  const m = hypothesis.length;
  const width = m + 1;
  const cost = new Int32Array((n + 1) * width);
  const at = (i: number, j: number): number => cost[i * width + j] ?? 0;

  for (let i = 0; i <= n; i++) {
    cost[i * width] = i;
  }
  for (let j = 0; j <= m; j++) {
    cost[j] = j;
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const diagonal = at(i - 1, j - 1) + (reference[i - 1] === hypothesis[j - 1] ? 0 : 1);
      const deletion = at(i - 1, j) + 1;
      const insertion = at(i, j - 1) + 1;
      cost[i * width + j] = Math.min(diagonal, deletion, insertion);
    }
  }

  let hits = 0;
  let substitutions = 0;
  let deletions = 0;
  let insertions = 0;
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const current = at(i, j);
    if (i > 0 && j > 0) {
      const same = reference[i - 1] === hypothesis[j - 1];
      if (at(i - 1, j - 1) + (same ? 0 : 1) === current) {
        if (same) {
          hits += 1;
        } else {
          substitutions += 1;
        }
        i -= 1;
        j -= 1;
        continue;
      }
    }
    if (i > 0 && at(i - 1, j) + 1 === current) {
      deletions += 1;
      i -= 1;
      continue;
    }
    insertions += 1;
    j -= 1;
  }

  return { hits, substitutions, deletions, insertions, referenceWords: n, hypothesisWords: m };
}

/**
 * The word error rate of a hypothesis against a reference, after `normalizeTranscript` on both texts.
 * Throws `RangeError` if the reference has no tokens.
 */
export function wordErrorRate(reference: string, hypothesis: string): WordErrorResult {
  const referenceTokens = normalizeTranscript(reference);
  const hypothesisTokens = normalizeTranscript(hypothesis);
  if (referenceTokens.length === 0) {
    throw new RangeError(`The reference has no words after normalization: ${JSON.stringify(reference)}`);
  }
  const alignment = alignWords(referenceTokens, hypothesisTokens);
  const errors = alignment.substitutions + alignment.deletions + alignment.insertions;
  return {
    ...alignment,
    errors,
    wer: errors / alignment.referenceWords,
    referenceTokens,
    hypothesisTokens,
  };
}

/** The corpus WER: `sum(S + D + I) / sum(N)`, or `null` if `sum(N)` is 0. */
export function corpusWer(
  rows: readonly Pick<WordAlignment, "substitutions" | "deletions" | "insertions" | "referenceWords">[],
): number | null {
  let errors = 0;
  let words = 0;
  for (const row of rows) {
    errors += row.substitutions + row.deletions + row.insertions;
    words += row.referenceWords;
  }
  return words === 0 ? null : errors / words;
}
