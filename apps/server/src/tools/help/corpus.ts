import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/**
 * The help corpus is demo data in apps/server/config/help/articles.json.
 * This module only reads and validates it. It holds no article text.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HELP_ARTICLES_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "config",
  "help",
  "articles.json",
);

export interface HelpArticle {
  readonly id: string;
  readonly title: string;
  readonly body: string;
}

export interface HelpCorpus {
  readonly version: 1;
  readonly demoData: true;
  readonly note: string;
  readonly articles: readonly HelpArticle[];
}

/**
 * Lower case. Each run of characters that are not a-z or 0-9 becomes 1 space.
 * No space at the start or at the end.
 */
export function normalizeHelpText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** R3: lower-case words of a-z and 0-9, with 1 hyphen between 2 words. */
const ARTICLE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** R4: 3 to 8 words, with 1 space between 2 words. */
const TITLE_WORDS = /^[^ ]+( [^ ]+){2,7}$/;
/** R6: each character is ASCII from 0x20 to 0x7E. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/** R7: the text that a title or a body must not contain. Gives the reason, or null. */
export function forbiddenHelpText(text: string): string | null {
  if (/http/i.test(text)) return "the text http";
  if (text.includes("@")) return "the character @";
  if (/[0-9]{7,}/.test(text)) return "a run of 7 or more digits";
  const ch = /[*#`|[\]<>]/.exec(text);
  if (ch) return `the character ${ch[0]}`;
  return null;
}

/** R6 and R7 for one text field. The path names the field in the message. */
function checkText(value: string, ctx: z.RefinementCtx): void {
  if (!PRINTABLE_ASCII.test(value)) {
    ctx.addIssue({ code: "custom", message: "each character must be ASCII from 0x20 to 0x7E" });
    return;
  }
  const reason = forbiddenHelpText(value);
  if (reason !== null) {
    ctx.addIssue({ code: "custom", message: `must not contain ${reason}` });
  }
}

const articleSchema = z
  .object({
    id: z
      .string()
      .min(3)
      .max(40)
      .regex(ARTICLE_ID, "id must be lower-case words of a-z and 0-9 with 1 hyphen between 2 words")
      .refine((id) => id !== "none", "id must not be none"),
    title: z
      .string()
      .regex(TITLE_WORDS, "title must have 3 to 8 words, with 1 space between 2 words")
      .superRefine(checkText),
    body: z.string().min(150).max(500).superRefine(checkText),
  })
  .strict();

const corpusSchema = z
  .object({
    version: z.literal(1),
    demoData: z.literal(true),
    note: z
      .string()
      .refine((note) => note.toLowerCase().includes("demo data"), "note must contain the words demo data"),
    articles: z.array(articleSchema).min(1),
  })
  .strict();

/**
 * Validates a help corpus (rules R1 to R7). Throws an Error if the input is not valid.
 */
export function parseHelpCorpus(value: unknown): HelpCorpus {
  const result = corpusSchema.safeParse(value);
  if (!result.success) {
    throw new Error(`help corpus is not valid: ${z.prettifyError(result.error)}`);
  }
  const ids = new Set<string>();
  const titles = new Map<string, string>();
  for (const article of result.data.articles) {
    if (ids.has(article.id)) {
      throw new Error(`help corpus is not valid: 2 articles have the id ${article.id}`);
    }
    ids.add(article.id);
    const title = normalizeHelpText(article.title);
    const other = titles.get(title);
    if (other !== undefined) {
      throw new Error(
        `help corpus is not valid: the articles ${other} and ${article.id} have the same title after normalization`,
      );
    }
    titles.set(title, article.id);
  }
  const articles: HelpArticle[] = result.data.articles.map((a) => ({
    id: a.id,
    title: a.title,
    body: a.body,
  }));
  return { version: 1, demoData: true, note: result.data.note, articles };
}

/** Reads a JSON file. Throws an Error if the file is absent or not valid JSON. */
export function readHelpJson(filePath: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`cannot read the ${label} ${filePath}`, { cause: err });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error(`the ${label} ${filePath} is not valid JSON`, { cause: err });
  }
}

/**
 * Reads and validates the help corpus file. Throws an Error if the file is
 * absent or not valid.
 */
export function loadHelpCorpus(filePath: string = HELP_ARTICLES_PATH): HelpCorpus {
  return parseHelpCorpus(readHelpJson(filePath, "help corpus"));
}
