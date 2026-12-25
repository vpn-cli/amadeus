import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { normalizeHelpText, readHelpJson, type HelpCorpus } from "./corpus.js";

/**
 * The labeled query set of the help search is demo data in
 * apps/server/config/help/queries.json. This module only reads and validates it.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HELP_QUERIES_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "config",
  "help",
  "queries.json",
);

/** The `expected` value of a query that no article answers. */
export const HELP_EXPECTED_NONE = "none";

export interface HelpQuery {
  readonly id: string;
  readonly query: string;
  /** The id of the article that answers the query, or HELP_EXPECTED_NONE. */
  readonly expected: string;
}

export interface HelpQuerySet {
  readonly version: 1;
  readonly demoData: true;
  readonly queries: readonly HelpQuery[];
}

/** Q3: 3 to 25 words, with 1 space between 2 words. */
const QUERY_WORDS = /^[^ ]+( [^ ]+){2,24}$/;
/** Q3: each character is ASCII from 0x20 to 0x7E. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

const querySchema = z
  .object({
    id: z.string().regex(/^q[0-9]{2,3}$/, "id must be q and 2 or 3 digits"),
    query: z
      .string()
      .regex(PRINTABLE_ASCII, "each character must be ASCII from 0x20 to 0x7E")
      .regex(QUERY_WORDS, "query must have 3 to 25 words, with 1 space between 2 words"),
    expected: z.string().min(1),
  })
  .strict();

const querySetSchema = z
  .object({
    version: z.literal(1),
    demoData: z.literal(true),
    queries: z.array(querySchema).min(1),
  })
  .strict();

/**
 * Validates a labeled query set against a corpus (rules Q1 to Q5).
 * Throws an Error if the input is not valid.
 */
export function parseHelpQuerySet(value: unknown, corpus: HelpCorpus): HelpQuerySet {
  const result = querySetSchema.safeParse(value);
  if (!result.success) {
    throw new Error(`help query set is not valid: ${z.prettifyError(result.error)}`);
  }
  const articleIds = new Set(corpus.articles.map((a) => a.id));
  const titles = corpus.articles.map((a) => ({ id: a.id, text: normalizeHelpText(a.title) }));
  const ids = new Set<string>();
  const texts = new Map<string, string>();
  for (const q of result.data.queries) {
    if (ids.has(q.id)) {
      throw new Error(`help query set is not valid: 2 queries have the id ${q.id}`);
    }
    ids.add(q.id);
    const nq = normalizeHelpText(q.query);
    const other = texts.get(nq);
    if (other !== undefined) {
      throw new Error(
        `help query set is not valid: the queries ${other} and ${q.id} are equal after normalization`,
      );
    }
    texts.set(nq, q.id);
    if (q.expected !== HELP_EXPECTED_NONE && !articleIds.has(q.expected)) {
      throw new Error(
        `help query set is not valid: query ${q.id} expects ${q.expected}, which is not an article id and not ${HELP_EXPECTED_NONE}`,
      );
    }
    for (const title of titles) {
      if (nq === title.text || nq.includes(title.text)) {
        throw new Error(
          `help query set is not valid: query ${q.id} copies the title of the article ${title.id}`,
        );
      }
    }
  }
  const queries: HelpQuery[] = result.data.queries.map((q) => ({
    id: q.id,
    query: q.query,
    expected: q.expected,
  }));
  return { version: 1, demoData: true, queries };
}

/**
 * Reads and validates the query set file against a corpus. Throws an Error if
 * the file is absent or not valid.
 */
export function loadHelpQuerySet(
  corpus: HelpCorpus,
  filePath: string = HELP_QUERIES_PATH,
): HelpQuerySet {
  return parseHelpQuerySet(readHelpJson(filePath, "help query set"), corpus);
}
