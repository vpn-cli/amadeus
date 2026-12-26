import { z } from "zod";
import type { Tool, ToolContext, ToolDefinition } from "../adapters/types.js";
import type { HelpRetriever, HelpSearchHit } from "./help/retriever.js";

/**
 * The `search_help` tool: it gives the best help articles for a general question
 * of the user. It depends only on the HelpRetriever interface, so the retriever
 * can change with no change to the tool.
 *
 * The result uses the key `ref` for the article id, not `id`. Reason:
 * `extractKnownIdsFromToolResult` in `pipeline/spoken-form.ts` reads each key
 * `id`, `*_id` and `*Id` as an order ID.
 */

export const SEARCH_HELP_TOOL_NAME = "search_help" as const;
export const SEARCH_HELP_MAX_ARTICLES = 3;
export const SEARCH_HELP_MAX_TEXT_CHARS = 500;
export const SEARCH_HELP_MAX_QUERY_CHARS = 300;
export const SEARCH_HELP_NOT_FOUND_MESSAGE = "No help article matches this question.";

export const SearchHelpArgsSchema = z
  .object({
    query: z.string().trim().min(1).max(SEARCH_HELP_MAX_QUERY_CHARS),
  })
  .strict();
export type SearchHelpArgs = z.infer<typeof SearchHelpArgsSchema>;

export interface SearchHelpArticle {
  readonly ref: string;
  readonly title: string;
  readonly text: string;
}

export interface SearchHelpFoundResult {
  readonly found: true;
  readonly query: string;
  readonly articles: readonly SearchHelpArticle[];
}

export interface SearchHelpNotFoundResult {
  readonly found: false;
  readonly query: string;
  readonly status: "not_found";
  readonly message: string;
}

export type SearchHelpResult = SearchHelpFoundResult | SearchHelpNotFoundResult;

/** The JSON tool definition of `search_help` for the LLM. The key sequence is part of the tool schema version. */
export const SEARCH_HELP_DEFINITION: ToolDefinition = {
  name: "search_help",
  description: "Search the help articles of the shop for a general question, for example about delivery, returns, refunds, payment, warranty or the account. Do not use it for the status of one order.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "The question of the user in a few words, e.g. 'return a damaged item'.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

/** tools-v5 (G31): the same name and argument schema as SEARCH_HELP_DEFINITION, with shorter descriptions. */
export const SEARCH_HELP_DEFINITION_V2: ToolDefinition = {
  name: "search_help",
  description: "Search the shop help articles (delivery, returns, refunds, payment, warranty, account). Not for an order status.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "A short question, e.g. 'return a damaged item'.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

/**
 * Gives `text` if it has `maxChars` characters or fewer. If not, it cuts the text
 * at the last space before `maxChars - 3` characters and adds "...".
 */
export function boundHelpText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  let head = text.slice(0, Math.max(0, maxChars - 3));
  const lastSpace = head.lastIndexOf(" ");
  if (lastSpace > 0) {
    head = head.slice(0, lastSpace);
  }
  return `${head.trimEnd()}...`;
}

function abortedError(): Error {
  return new Error(`${SEARCH_HELP_TOOL_NAME} aborted`);
}

/**
 * Settles with the search promise, or rejects at once when the signal aborts first.
 * The abort listener is removed when the search settles.
 */
function untilAbort(
  search: Promise<readonly HelpSearchHit[]>,
  signal: AbortSignal,
): Promise<readonly HelpSearchHit[]> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    search.then(
      (hits) => {
        signal.removeEventListener("abort", onAbort);
        resolve(hits);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function toArticle(hit: HelpSearchHit): SearchHelpArticle {
  return {
    ref: hit.article.id,
    title: hit.article.title,
    text: boundHelpText(hit.article.body, SEARCH_HELP_MAX_TEXT_CHARS),
  };
}

/** Creates the `search_help` tool on a help retriever. */
export function createSearchHelpTool(retriever: HelpRetriever): Tool<SearchHelpArgs> {
  return {
    name: SEARCH_HELP_TOOL_NAME,
    description: SEARCH_HELP_DEFINITION.description,
    argsSchema: SearchHelpArgsSchema,
    async run(args: SearchHelpArgs, ctx: ToolContext): Promise<SearchHelpResult> {
      const { signal } = ctx;
      if (signal.aborted) {
        throw abortedError();
      }
      const hits = await untilAbort(
        retriever.search(args.query, { limit: SEARCH_HELP_MAX_ARTICLES, signal }),
        signal,
      );
      if (signal.aborted) {
        throw abortedError();
      }
      if (hits.length === 0) {
        return {
          found: false,
          query: args.query,
          status: "not_found",
          message: SEARCH_HELP_NOT_FOUND_MESSAGE,
        };
      }
      return {
        found: true,
        query: args.query,
        articles: hits.slice(0, SEARCH_HELP_MAX_ARTICLES).map(toArticle),
      };
    },
  };
}
