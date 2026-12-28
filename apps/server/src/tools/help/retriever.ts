import type { HelpArticle } from "./corpus.js";

/**
 * The small interface of a help retriever. The search_help tool depends only on
 * this interface, so that a later retriever (for example with an embeddings
 * model) can replace the lexical retriever with no change to the tool.
 */

/** One article of a search result, with the score of the retriever. A higher score is a better match. */
export interface HelpSearchHit {
  readonly article: HelpArticle;
  readonly score: number;
}

export interface HelpSearchOptions {
  /** The maximum number of hits. A whole number of 1 or more. */
  readonly limit: number;
  /** The AbortSignal of the turn. The search stops when it is aborted. */
  readonly signal: AbortSignal;
  /**
   * true: the text is the full sentence of the user, not a search query of the model. The retriever can
   * then ask for a stronger match. Not given: the text is a search query.
   */
  readonly userText?: boolean;
}

export interface HelpRetriever {
  /** A short, stable name of the retriever, for reports and logs. */
  readonly name: string;
  /**
   * Gives the best articles for a query, with the best article first.
   * Gives [] if no article matches. Rejects if the signal is aborted.
   */
  search(query: string, options: HelpSearchOptions): Promise<readonly HelpSearchHit[]>;
}
