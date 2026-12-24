/**
 * Text-rule baseline for the end of a user turn (roadmap Phase 3).
 *
 * Pure module: no I/O, no timers, no clock. `scoreTurnText` gives the
 * probability, from 0 to 1, that a partial transcript is a complete user turn,
 * or `null` when the text gives no evidence. The first rule that applies gives
 * the result. The sequence of `TURN_TEXT_RULES` is the sequence of the rules.
 *
 * No runtime module calls this function in this task. A detector in the
 * runtime needs the `TurnDetector` interface (see docs/turn-policy.md).
 */

export const TURN_TEXT_RULES = [
  "empty",
  "open_punctuation",
  "terminal_punctuation",
  "filler",
  "dangling_word",
  "no_rule",
] as const;

export type TurnTextRule = (typeof TURN_TEXT_RULES)[number];

/** The turn is complete. */
export const TURN_TEXT_SCORE_COMPLETE = 1;
/** The text gives no strong evidence in either direction. */
export const TURN_TEXT_SCORE_NEUTRAL = 0.5;
/** The turn is not complete. */
export const TURN_TEXT_SCORE_INCOMPLETE = 0;

/** A turn that ends with one of these words is not complete. */
export const TURN_TEXT_FILLER_WORDS: readonly string[] = ["um", "uh", "er", "erm", "hmm"];

/** A turn that ends with one of these words needs more words. */
export const TURN_TEXT_DANGLING_WORDS: readonly string[] = [
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "because",
  "to",
  "of",
  "for",
  "with",
  "at",
  "from",
  "about",
  "is",
  "are",
  "was",
  "were",
  "am",
  "my",
  "your",
  "our",
  "their",
];

export interface TurnTextScore {
  /** Probability, from 0 to 1, that the turn is complete. `null` means no score. */
  readonly score: number | null;
  readonly rule: TurnTextRule;
}

const HAS_WORD_CHARACTER_RE = /[a-z0-9]/;
const WORD_RE = /[a-z0-9']+/g;
const ELLIPSIS = "\u2026";
const OPEN_END_CHARACTERS = [",", ";", ":", "-"];
const TERMINAL_END_CHARACTERS = [".", "?", "!"];

const FILLER_WORDS = new Set(TURN_TEXT_FILLER_WORDS);
const DANGLING_WORDS = new Set(TURN_TEXT_DANGLING_WORDS);

function lastWord(text: string): string | null {
  const words = text.match(WORD_RE);
  return words === null ? null : (words[words.length - 1] ?? null);
}

/**
 * Gives a score for a partial transcript.
 * Example: "My order number is" gives `{ score: 0, rule: "dangling_word" }`.
 */
export function scoreTurnText(transcript: string): TurnTextScore {
  const text = transcript.trim().toLowerCase();

  if (!HAS_WORD_CHARACTER_RE.test(text)) {
    return { score: null, rule: "empty" };
  }

  const lastCharacter = text.charAt(text.length - 1);
  if (text.endsWith("...") || lastCharacter === ELLIPSIS || OPEN_END_CHARACTERS.includes(lastCharacter)) {
    return { score: TURN_TEXT_SCORE_INCOMPLETE, rule: "open_punctuation" };
  }

  if (TERMINAL_END_CHARACTERS.includes(lastCharacter)) {
    return { score: TURN_TEXT_SCORE_COMPLETE, rule: "terminal_punctuation" };
  }

  const word = lastWord(text);
  if (word !== null && FILLER_WORDS.has(word)) {
    return { score: TURN_TEXT_SCORE_INCOMPLETE, rule: "filler" };
  }
  if (word !== null && DANGLING_WORDS.has(word)) {
    return { score: TURN_TEXT_SCORE_INCOMPLETE, rule: "dangling_word" };
  }

  return { score: TURN_TEXT_SCORE_NEUTRAL, rule: "no_rule" };
}
