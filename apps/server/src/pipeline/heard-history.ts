// G35: the text of an interrupted reply in the LLM history. No I/O, no timers, no clock.

/** The mark that `session/heard.ts` puts at the end of a heard text that stops in a sentence. */
const HEARD_CUT_MARK = "...";

/**
 * Pure G35 rule. Gives the words of a heard text that stops in a sentence, without the cut mark:
 * `It should arrive...` gives `It should arrive`. Gives null for a heard text that does not end
 * with the mark, because that text ends at a sentence end.
 */
export function cutHeardWords(heardText: string): string | null {
  const text = heardText.trim();
  if (!text.endsWith(HEARD_CUT_MARK)) {
    return null;
  }
  return text.slice(0, -HEARD_CUT_MARK.length).trimEnd();
}

/**
 * The note that takes the place of a cut assistant message in the LLM history (G35). It is the
 * content of a system message, so the model sees no assistant message that stops in a sentence.
 * The text is the note of the measurement in docs/data/interrupted-history-replay.json.
 */
export function interruptedReplyNote(heardWords: string): string {
  return `The caller interrupted your reply to the message above. The caller heard only these words: "${heardWords}"`;
}
