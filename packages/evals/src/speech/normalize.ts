import { normalizeApostrophes } from "../graders/text.js";

const DIGIT_WORDS: ReadonlyMap<string, string> = new Map([
  ["zero", "0"],
  ["one", "1"],
  ["two", "2"],
  ["three", "3"],
  ["four", "4"],
  ["five", "5"],
  ["six", "6"],
  ["seven", "7"],
  ["eight", "8"],
  ["nine", "9"],
]);

const ZERO_LETTER_WORDS: ReadonlySet<string> = new Set(["oh", "o"]);

const DIGITS_ONLY = /^[0-9]+$/;

/** A period or a comma with a letter or a digit on each side, as in "p.m" or "451,289". */
const INNER_PERIOD_OR_COMMA = /(?<=[\p{L}\p{N}])[.,](?=[\p{L}\p{N}])/gu;

/** A run of characters that are not letters, combining marks or digits. */
const NOT_WORD_CHARACTERS = /[^\p{L}\p{M}\p{N}]+/gu;

function isDigitToken(token: string | undefined): boolean {
  return token !== undefined && DIGITS_ONLY.test(token);
}

/**
 * Changes a transcript to the tokens of the WER and order-ID scores.
 *
 * 1. Unicode NFKC, straight apostrophes, lower case. All apostrophes are deleted ("what's" gives "whats").
 * 2. A period or a comma between two letters or digits is deleted ("p.m." gives "pm", "451,289" gives "451289").
 * 3. Each other run of characters that are not letters or digits is one space. The text is split at spaces.
 * 4. The words "zero" to "nine" become the digits "0" to "9".
 * 5. "oh" and "o" become "0" when a neighbor token has only digits. This repeats until no token changes.
 * 6. Each run of adjacent tokens with only digits becomes one token ("1 0 4 2" gives "1042").
 *
 * Thus "1042", "1 0 4 2" and "one oh four two" all give the token "1042".
 * Compound number words ("ten forty two") do not change.
 */
export function normalizeTranscript(text: string): string[] {
  const cleaned = normalizeApostrophes(text.normalize("NFKC"))
    .toLowerCase()
    .replace(/'/g, "")
    .replace(INNER_PERIOD_OR_COMMA, "")
    .replace(NOT_WORD_CHARACTERS, " ");

  const tokens = cleaned
    .split(" ")
    .filter((token) => token !== "")
    .map((token) => DIGIT_WORDS.get(token) ?? token);

  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token !== undefined && ZERO_LETTER_WORDS.has(token) && (isDigitToken(tokens[i - 1]) || isDigitToken(tokens[i + 1]))) {
        tokens[i] = "0";
        changed = true;
      }
    }
  }

  const joined: string[] = [];
  for (const token of tokens) {
    const last = joined.length - 1;
    if (isDigitToken(token) && isDigitToken(joined[last])) {
      joined[last] += token;
    } else {
      joined.push(token);
    }
  }
  return joined;
}
