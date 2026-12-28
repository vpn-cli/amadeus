import type { HelpArticle } from "./corpus.js";
import type { HelpRetriever, HelpSearchHit, HelpSearchOptions } from "./retriever.js";

/**
 * A lexical help retriever with a BM25 score. Pure TypeScript: no model, no
 * network, no I/O, no clock. The index is made 1 time, when the retriever is made.
 */

export const LEXICAL_RETRIEVER_NAME = "bm25-lexical";

export interface LexicalRetrieverParams {
  /** BM25 term frequency saturation. More than 0. */
  readonly k1: number;
  /** BM25 length normalization, from 0 to 1. */
  readonly b: number;
  /** A title token counts as this number of body tokens. 1 or more. */
  readonly titleWeight: number;
  /** A hit must have a score of this value or more. 0 or more. */
  readonly minScore: number;
}

// Selected with the committed query set (n = 50): a grid of titleWeight 1 to 4 (step 0.5) and minScore 0 to 6 (step 0.25).
// The rule: the most hits at 1, then the most hits at 3. A 'none' query is a hit only when the result is [].
// Result: titleWeight 3, minScore 2.75, hit at 1 = 34/50, hit at 3 = 37/50, and 7 of 8 'none' queries give [].
export const DEFAULT_LEXICAL_PARAMS: LexicalRetrieverParams = {
  k1: 1.2,
  b: 0.75,
  titleWeight: 3,
  minScore: 2.75,
};

/**
 * The stronger rule for the full sentence of the user: the score, multiplied by the share of the words of
 * the user that the article has, must be this value or more. Reason: the score is a sum, so a long sentence
 * gets a sufficient score from 1 common word such as "items". The share makes such a match weak.
 * Selected with the half `select` of user-text-pairs.json. See docs/help-search.md.
 */
export const MIN_USER_TEXT_MATCH = 2;

export interface LexicalHelpRetriever extends HelpRetriever {
  readonly params: LexicalRetrieverParams;
}

/** A fixed list of common English words. A stop word is not a token. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "about", "above", "after", "again", "against", "all", "also", "am", "an", "and", "any", "anyone",
  "anything", "are", "as", "at", "be", "because", "been", "before", "being", "below", "between", "both",
  "but", "by", "can", "cannot", "could", "did", "do", "does", "doing", "down", "during", "each", "even",
  "ever", "few", "for", "from", "further", "get", "got", "had", "has", "have", "having", "he", "her", "here",
  "hers", "herself", "him", "himself", "his", "how", "i", "if", "in", "into", "is", "it", "its", "itself",
  "just", "let", "many", "may", "me", "might", "more", "most", "much", "must", "my", "myself", "no", "nor",
  "not", "now", "of", "off", "on", "once", "only", "or", "other", "our", "ours", "ourselves", "out", "over",
  "own", "please", "really", "same", "shall", "she", "should", "so", "some", "someone", "something", "still",
  "such", "than", "that", "the", "their", "theirs", "them", "themselves", "then", "there", "these", "they",
  "this", "those", "through", "to", "too", "under", "until", "up", "us", "very", "was", "we", "were", "what",
  "when", "where", "which", "while", "who", "whom", "why", "will", "with", "would", "yet", "you", "your",
  "yours", "yourself", "yourselves",
]);

/** A stem must keep 3 or more characters. */
const MIN_STEM = 3;

/**
 * Removes 1 final ing, ed, es or s. No other change is made.
 * - es only after s, x, z, ch or sh (boxes, switches), else only the s (charges, refunds).
 * - A final ss does not change (address).
 */
function stem(token: string): string {
  const strip = (suffix: string): string | null =>
    token.endsWith(suffix) && token.length - suffix.length >= MIN_STEM
      ? token.slice(0, token.length - suffix.length)
      : null;
  const ing = strip("ing");
  if (ing !== null) return ing;
  const ed = strip("ed");
  if (ed !== null) return ed;
  const es = strip("es");
  if (es !== null && /(s|x|z|ch|sh)$/.test(es)) return es;
  if (token.endsWith("ss")) return token;
  return strip("s") ?? token;
}

/**
 * A contraction adds only stop words: "doesn't" is "does not", and "I've" is "I have". Without this step,
 * the split gives the unknown words "doesn" and "t". The apostrophe is ' or U+2019.
 */
const CONTRACTIONS = /\b[a-z]+n['\u2019]t\b|['\u2019](?:s|re|ve|ll|d|m)\b/g;

/**
 * Lower case, then contractions are removed, then a split at each character that is not a-z or 0-9.
 * Stop words are removed, and a final ing, ed, es or s is removed.
 */
export function tokenizeHelpText(text: string): string[] {
  const tokens: string[] = [];
  for (const word of text.toLowerCase().replace(CONTRACTIONS, " ").split(/[^a-z0-9]+/)) {
    if (word === "" || STOP_WORDS.has(word)) continue;
    tokens.push(stem(word));
  }
  return tokens;
}

interface IndexedArticle {
  readonly article: HelpArticle;
  /** tf(t, d): body count + titleWeight * title count. */
  readonly tf: ReadonlyMap<string, number>;
  /** len(d) / avgLen. */
  readonly relLen: number;
}

function validParams(params: LexicalRetrieverParams): LexicalRetrieverParams {
  const { k1, b, titleWeight, minScore } = params;
  if (!(Number.isFinite(k1) && k1 > 0)) throw new RangeError(`k1 must be more than 0, not ${k1}`);
  if (!(Number.isFinite(b) && b >= 0 && b <= 1)) throw new RangeError(`b must be from 0 to 1, not ${b}`);
  if (!(Number.isFinite(titleWeight) && titleWeight >= 1)) {
    throw new RangeError(`titleWeight must be 1 or more, not ${titleWeight}`);
  }
  if (!(Number.isFinite(minScore) && minScore >= 0)) {
    throw new RangeError(`minScore must be 0 or more, not ${minScore}`);
  }
  return { k1, b, titleWeight, minScore };
}

function compareHits(x: HelpSearchHit, y: HelpSearchHit): number {
  if (x.score !== y.score) return y.score - x.score;
  if (x.article.id < y.article.id) return -1;
  return x.article.id > y.article.id ? 1 : 0;
}

/**
 * Makes a BM25 retriever for the articles. Throws a RangeError if a param is out of range.
 * An empty article list is permitted: each search then gives [].
 */
export function createLexicalHelpRetriever(
  articles: readonly HelpArticle[],
  params: Partial<LexicalRetrieverParams> = {},
): LexicalHelpRetriever {
  const p = validParams({ ...DEFAULT_LEXICAL_PARAMS, ...params });

  const counted = articles.map((article) => {
    const tf = new Map<string, number>();
    const body = tokenizeHelpText(article.body);
    const title = tokenizeHelpText(article.title);
    for (const t of body) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of title) tf.set(t, (tf.get(t) ?? 0) + p.titleWeight);
    return { article, tf, len: body.length + p.titleWeight * title.length };
  });
  const n = counted.length;
  const avgLen = n === 0 ? 0 : counted.reduce((sum, c) => sum + c.len, 0) / n;
  const index: IndexedArticle[] = counted.map((c) => ({
    article: c.article,
    tf: c.tf,
    relLen: avgLen > 0 ? c.len / avgLen : 0,
  }));
  const idf = new Map<string, number>();
  const df = new Map<string, number>();
  for (const entry of index) {
    for (const t of entry.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  }
  for (const [t, count] of df) idf.set(t, Math.log(1 + (n - count + 0.5) / (count + 0.5)));

  function score(queryTokens: readonly string[], entry: IndexedArticle): number {
    let sum = 0;
    for (const t of queryTokens) {
      const f = entry.tf.get(t);
      if (f === undefined) continue;
      const w = idf.get(t) ?? 0;
      sum += (w * f * (p.k1 + 1)) / (f + p.k1 * (1 - p.b + p.b * entry.relLen));
    }
    return sum;
  }

  return {
    name: LEXICAL_RETRIEVER_NAME,
    params: p,
    // async by the HelpRetriever interface: a later retriever runs a model. This search has no wait.
    async search(query: string, options: HelpSearchOptions): Promise<readonly HelpSearchHit[]> {
      const { limit, signal, userText = false } = options;
      if (signal.aborted) throw new Error("help search aborted", { cause: signal.reason });
      if (!Number.isInteger(limit) || limit < 1) {
        throw new RangeError(`limit must be a whole number of 1 or more, not ${limit}`);
      }
      const words = new Set(tokenizeHelpText(query));
      const queryTokens = [...words].filter((t) => idf.has(t));
      if (queryTokens.length === 0) return [];
      const hits: HelpSearchHit[] = [];
      for (const entry of index) {
        const s = score(queryTokens, entry);
        if (!(s > 0 && s >= p.minScore)) continue;
        if (userText) {
          const share = queryTokens.filter((t) => entry.tf.has(t)).length / words.size;
          if (s * share < MIN_USER_TEXT_MATCH) continue;
        }
        hits.push({ article: entry.article, score: s });
      }
      return hits.sort(compareHits).slice(0, limit);
    },
  };
}
