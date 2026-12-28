import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { normalizeHelpText, readHelpJson, type HelpCorpus } from "../../src/tools/help/corpus.js";
import { HELP_EXPECTED_NONE } from "../../src/tools/help/query-set.js";

/**
 * The pairs of a model query and a user text in apps/server/config/help/user-text-pairs.json.
 * An agent wrote them. They are test data for the second help search, never training data.
 * The half `select` selects the rule. The half `held-out` only tests the selected rule.
 */

export const HELP_USER_TEXT_PAIRS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "config",
  "help",
  "user-text-pairs.json",
);

export const HELP_PAIR_HALVES = ["select", "held-out"] as const;
export type HelpPairHalf = (typeof HELP_PAIR_HALVES)[number];

const pairSchema = z
  .object({
    id: z.string().regex(/^p[0-9]{3}$/, "id must be p and 3 digits"),
    half: z.enum(HELP_PAIR_HALVES),
    /** The query that the model writes. */
    query: z.string().min(1),
    /** The words of the user in the same turn. */
    userText: z.string().min(1),
    /** The id of the article that answers the user, or HELP_EXPECTED_NONE. */
    expected: z.string().min(1),
  })
  .strict();
export type HelpUserTextPair = Readonly<z.infer<typeof pairSchema>>;

const pairSetSchema = z
  .object({
    version: z.literal(1),
    demoData: z.literal(true),
    note: z.string().includes("never training data"),
    pairs: z.array(pairSchema).min(1),
  })
  .strict();

/** Validates the pairs against a corpus. Throws an Error if the input is not valid. */
export function parseHelpUserTextPairs(value: unknown, corpus: HelpCorpus): readonly HelpUserTextPair[] {
  const result = pairSetSchema.safeParse(value);
  if (!result.success) {
    throw new Error(`help user text pairs are not valid: ${z.prettifyError(result.error)}`);
  }
  const expected = new Set([HELP_EXPECTED_NONE, ...corpus.articles.map((a) => a.id)]);
  const ids = new Set<string>();
  const texts = new Set<string>();
  for (const pair of result.data.pairs) {
    const text = normalizeHelpText(pair.userText);
    if (ids.has(pair.id) || texts.has(text)) {
      throw new Error(`help user text pairs are not valid: the id or the user text of ${pair.id} is not unique`);
    }
    if (!expected.has(pair.expected)) {
      throw new Error(`help user text pairs are not valid: ${pair.id} expects the unknown article ${pair.expected}`);
    }
    ids.add(pair.id);
    texts.add(text);
  }
  return result.data.pairs;
}

export function loadHelpUserTextPairs(corpus: HelpCorpus): readonly HelpUserTextPair[] {
  return parseHelpUserTextPairs(readHelpJson(HELP_USER_TEXT_PAIRS_PATH, "help user text pairs"), corpus);
}
