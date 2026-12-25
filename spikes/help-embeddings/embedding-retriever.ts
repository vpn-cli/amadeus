// A help retriever with an embeddings model. Pure: the model is a function that the caller gives.
// It has the HelpRetriever interface of apps/server, so the tool search_help could use it with no change.
import type { HelpArticle } from "../../apps/server/src/tools/help/corpus.js";
import type { HelpRetriever, HelpSearchHit, HelpSearchOptions } from "../../apps/server/src/tools/help/retriever.js";
import { dot } from "./pooling.js";

/** Gives the vector of length 1 of one text. It must stop and reject when the signal is aborted. */
export type EmbedText = (text: string, signal: AbortSignal) => Promise<Float32Array>;

export interface EmbeddingRetrieverOptions {
  readonly name: string;
  /** The articles and their vectors, in the same sequence. */
  readonly articles: readonly HelpArticle[];
  readonly articleVectors: readonly Float32Array[];
  /** Makes the query text from the query (for example, adds the query instruction of the model). */
  readonly queryText: (query: string) => string;
  readonly embed: EmbedText;
  /** A hit must have a cosine score of this value or more. -1 keeps each article. */
  readonly minScore: number;
}

function compareHits(x: HelpSearchHit, y: HelpSearchHit): number {
  if (x.score !== y.score) return y.score - x.score;
  if (x.article.id < y.article.id) return -1;
  return x.article.id > y.article.id ? 1 : 0;
}

/** All articles with their cosine scores, the best first. Equal scores go by the article id. */
export function rankArticles(
  queryVector: Float32Array,
  articles: readonly HelpArticle[],
  articleVectors: readonly Float32Array[],
): HelpSearchHit[] {
  if (articles.length !== articleVectors.length) {
    throw new RangeError(`${articles.length} articles but ${articleVectors.length} vectors`);
  }
  const hits: HelpSearchHit[] = [];
  articles.forEach((article, i) => {
    const vector = articleVectors[i];
    if (vector === undefined) throw new RangeError(`no vector for article ${i}`);
    hits.push({ article, score: dot(queryVector, vector) });
  });
  return hits.sort(compareHits);
}

export function createEmbeddingHelpRetriever(options: EmbeddingRetrieverOptions): HelpRetriever {
  const { name, articles, articleVectors, queryText, embed, minScore } = options;
  if (articles.length !== articleVectors.length) {
    throw new RangeError(`${articles.length} articles but ${articleVectors.length} vectors`);
  }
  if (!Number.isFinite(minScore) || minScore < -1 || minScore > 1) {
    throw new RangeError(`minScore must be from -1 to 1, not ${minScore}`);
  }
  return {
    name,
    async search(query: string, searchOptions: HelpSearchOptions): Promise<readonly HelpSearchHit[]> {
      const { limit, signal } = searchOptions;
      if (signal.aborted) throw new Error("help search aborted", { cause: signal.reason });
      if (!Number.isInteger(limit) || limit < 1) {
        throw new RangeError(`limit must be a whole number of 1 or more, not ${limit}`);
      }
      const vector = await embed(queryText(query), signal);
      if (signal.aborted) throw new Error("help search aborted", { cause: signal.reason });
      return rankArticles(vector, articles, articleVectors)
        .filter((hit) => hit.score >= minScore)
        .slice(0, limit);
    },
  };
}
