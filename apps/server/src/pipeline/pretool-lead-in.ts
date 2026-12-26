/**
 * G29 (amends G16b, DESIGN.md §3.2): pure helpers for the lookahead hold of a short
 * reaction (for example "Sorry about that!") before a pre-tool lead-in sentence (for example
 * "Let me pull that up for you."). No I/O, no timers, no clock.
 * The prompt voice-v4 permits a reaction only for good news, a done action or an apology
 * (VOICE_V4_REACTION_EXAMPLES in prompt.ts).
 */

/** A held sentence of 1 to this many words (divided at white space) is a short reaction. */
export const REACTION_MAX_WORDS = 4;

/** Lower-case openers of a pre-tool lead-in sentence (straight apostrophes). */
export const PRE_TOOL_LEAD_IN_OPENERS: readonly string[] = [
  "let me",
  "i'll",
  "i will",
  "one moment",
  "one sec",
  "one second",
  "just a moment",
  "just a sec",
  "just a second",
  "give me",
  "hold on",
  "checking",
  "pulling",
  "looking",
];

/** The result of `classifyLeadInStart` for the text after a held short reaction. */
export type LeadInStart = "lead_in" | "undecided" | "reply";

const WORD_CHAR_RE = /[\p{L}\p{N}']/u;

/** True when the sentence has 1 to `REACTION_MAX_WORDS` words, divided at white space. */
export function isShortReaction(sentence: string): boolean {
  const words = sentence.split(/\s+/).filter((word) => word.length > 0);
  return words.length >= 1 && words.length <= REACTION_MAX_WORDS;
}

/**
 * Classifies the start of the text after a held short reaction:
 * - `lead_in`: the text starts with an opener, and the next character is not a letter,
 *   a digit or an apostrophe;
 * - `undecided`: the text is empty, stops directly after an opener, or is the start of an opener;
 * - `reply`: all other text.
 */
export function classifyLeadInStart(pendingText: string): LeadInStart {
  const text = pendingText.replace(/[\u2018\u2019]/g, "'").trimStart().toLowerCase();
  if (text.length === 0) {
    return "undecided";
  }

  let undecided = false;
  for (const opener of PRE_TOOL_LEAD_IN_OPENERS) {
    if (text.startsWith(opener)) {
      const next = text[opener.length];
      if (next === undefined) {
        undecided = true;
      } else if (!WORD_CHAR_RE.test(next)) {
        return "lead_in";
      }
    } else if (opener.startsWith(text)) {
      undecided = true;
    }
  }
  return undecided ? "undecided" : "reply";
}
