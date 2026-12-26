import type { EmbeddingsAdapter } from "../../adapters/types.js";
import type { HelpArticle } from "./corpus.js";
import type { HelpRetriever, HelpSearchHit, HelpSearchOptions } from "./retriever.js";

/**
 * The help retriever with an embeddings model. It embeds each article 1 time at
 * the start, and each query with the AbortSignal of the turn. The score of a hit
 * is the cosine similarity: the dot product of 2 vectors with an L2 length of 1.
 * This file is pure: the adapter does the I/O and the model inference.
 */

/** The minimum cosine score of a hit, from the spike (spikes/help-embeddings). */
export const DEFAULT_EMBEDDING_MIN_SCORE = 0.36;

/** The passage text of an article: the title, a full stop, a space and the body. */
export function helpPassageText(article: { readonly title: string; readonly body: string }): string {
  return `${article.title}. ${article.body}`;
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i]! * b[i]!;
  return sum;
}

/** The best score first. Equal scores: the ascending article id. */
function compareHits(x: HelpSearchHit, y: HelpSearchHit): number {
  if (x.score !== y.score) return y.score - x.score;
  return Number(x.article.id > y.article.id) - Number(x.article.id < y.article.id);
}

/**
 * Gives each article with the dot product of its vector and the query vector as
 * the score, the best first. Throws a RangeError if the counts of articles and vectors differ.
 */
export function rankHelpArticles(
  queryVector: Float32Array,
  articles: readonly HelpArticle[],
  articleVectors: readonly Float32Array[],
): HelpSearchHit[] {
  if (articles.length !== articleVectors.length) {
    throw new RangeError(`${articles.length} articles need ${articles.length} vectors, not ${articleVectors.length}`);
  }
  return articles
    .map((article, i) => ({ article, score: dot(queryVector, articleVectors[i]!) }))
    .sort(compareHits);
}

export interface EmbeddingHelpRetriever extends HelpRetriever {
  /** A hit has a score of minScore or more. */
  readonly minScore: number;
}

export interface EmbeddingHelpRetrieverOptions {
  /** Stops the embed calls of the article vectors when it is aborted. */
  readonly signal: AbortSignal;
  /** From -1 to 1. Default: DEFAULT_EMBEDDING_MIN_SCORE. */
  readonly minScore?: number;
}

function abortedError(signal: AbortSignal): Error {
  return new Error("Embeddings help search aborted", { cause: signal.reason });
}

async function embedChecked(
  adapter: EmbeddingsAdapter,
  text: string,
  kind: "query" | "passage",
  signal: AbortSignal,
): Promise<Float32Array> {
  const vector = await adapter.embed(text, kind, signal);
  if (signal.aborted) throw abortedError(signal);
  if (vector.length !== adapter.dimension) {
    throw new RangeError(`The ${kind} vector has ${vector.length} values, not ${adapter.dimension}`);
  }
  return vector;
}

/**
 * Embeds each article 1 time, in corpus sequence, and gives the retriever.
 * Rejects with a RangeError for a wrong minScore (before any embed call) or a
 * wrong vector length. Rejects with an "aborted" Error if the signal aborts.
 */
export async function createEmbeddingHelpRetriever(
  articles: readonly HelpArticle[],
  adapter: EmbeddingsAdapter,
  options: EmbeddingHelpRetrieverOptions,
): Promise<EmbeddingHelpRetriever> {
  const minScore = options.minScore ?? DEFAULT_EMBEDDING_MIN_SCORE;
  if (!(Number.isFinite(minScore) && minScore >= -1 && minScore <= 1)) {
    throw new RangeError(`minScore must be from -1 to 1, not ${minScore}`);
  }
  const { signal } = options;
  if (signal.aborted) throw abortedError(signal);
  const corpus = [...articles];
  const vectors: Float32Array[] = [];
  for (const article of corpus) {
    vectors.push(await embedChecked(adapter, helpPassageText(article), "passage", signal));
  }

  return {
    name: adapter.name,
    minScore,
    async search(query: string, searchOptions: HelpSearchOptions): Promise<readonly HelpSearchHit[]> {
      const { limit, signal: turnSignal } = searchOptions;
      if (turnSignal.aborted) throw abortedError(turnSignal);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new RangeError(`limit must be a whole number of 1 or more, not ${limit}`);
      }
      // The adapter adds the prefix of the model. The query text does not change here.
      const queryVector = await embedChecked(adapter, query, "query", turnSignal);
      return rankHelpArticles(queryVector, corpus, vectors)
        .filter((hit) => hit.score >= minScore)
        .slice(0, limit);
    },
  };
}
