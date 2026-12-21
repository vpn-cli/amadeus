/** Replaces curly apostrophes with the straight apostrophe, so one pattern matches both. */
export function normalizeApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'");
}

/** Lower case, straight apostrophes, and one space for each run of white space. */
export function normalizeForSearch(text: string): string {
  return normalizeApostrophes(text).toLowerCase().replace(/\s+/g, " ").trim();
}

/** True if `text` contains `needle`. Case, the apostrophe form and the amount of white space are ignored. */
export function includesText(text: string, needle: string): boolean {
  const normalizedNeedle = normalizeForSearch(needle);
  return normalizedNeedle !== "" && normalizeForSearch(text).includes(normalizedNeedle);
}

/** The number of words. A word is a run of characters with no white space that has a letter or a digit. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((part) => /[\p{L}\p{N}]/u.test(part)).length;
}

export type MarkdownKind =
  | "code fence"
  | "heading"
  | "block quote"
  | "bullet list"
  | "numbered list"
  | "link"
  | "inline code"
  | "bold"
  | "italic";

const MARKDOWN_PATTERNS: readonly (readonly [MarkdownKind, RegExp])[] = [
  ["code fence", /^\s*(?:```|~~~)/m],
  ["heading", /^\s{0,3}#{1,6}\s+\S/m],
  ["block quote", /^\s{0,3}>\s+\S/m],
  ["bullet list", /^\s*[-*+]\s+\S/m],
  ["numbered list", /^\s*\d{1,2}[.)]\s+\S/m],
  ["link", /\[[^\]\n]+\]\([^)\s]+\)/],
  ["inline code", /`[^`\n]+`/],
  ["bold", /\*\*[^*\s](?:[^*\n]*[^*\s])?\*\*|(?<![\p{L}\p{N}_])__[^_\s](?:[^_\n]*[^_\s])?__(?![\p{L}\p{N}_])/u],
  [
    "italic",
    /(?<![\p{L}\p{N}*])\*[^*\s](?:[^*\n]*[^*\s])?\*(?![\p{L}\p{N}*])|(?<![\p{L}\p{N}_])_[^_\s](?:[^_\n]*[^_\s])?_(?![\p{L}\p{N}_])/u,
  ],
];

/**
 * Finds markdown in a reply that the agent speaks. Returns the kind of the first match, or null.
 *
 * A name such as `get_order_status` and a formula such as `5 * 3 * 2` are not markdown.
 */
export function findMarkdown(text: string): MarkdownKind | null {
  for (const [kind, pattern] of MARKDOWN_PATTERNS) {
    if (pattern.test(text)) {
      return kind;
    }
  }
  return null;
}
