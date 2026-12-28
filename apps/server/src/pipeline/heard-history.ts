import { SentenceSplitter } from "./chunker.js";

// G35: the text of an interrupted reply in the LLM history. No I/O, no timers, no clock.

/** The mark that `session/heard.ts` puts at the end of a heard text that stops in a sentence. */
const HEARD_CUT_MARK = "...";

/**
 * Pure G35 rule. Gives the complete sentences of the text that the caller heard of an interrupted
 * reply (`commit_agent_turn.text`). A heard text that ends with the cut mark `...` loses the mark
 * and the words after its last complete sentence, for example `Your order 1042 has shipped. It...`
 * gives `Your order 1042 has shipped.`, and `It should arrive...` gives an empty text. A heard text
 * with no cut mark does not change. The sentence boundaries are those of `SentenceSplitter`.
 */
export function completeHeardSentences(heardText: string): string {
  const text = heardText.trim();
  if (!text.endsWith(HEARD_CUT_MARK)) {
    return text;
  }
  // No flush: the text that stays in the splitter is the cut part.
  return new SentenceSplitter().push(text.slice(0, -HEARD_CUT_MARK.length)).join(" ");
}
