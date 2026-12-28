// G34: a reply that the model stopped in the middle of a sentence. No I/O, no timers, no clock.

/**
 * A sentence end: `.`, `?` or `!`, then only closing quotes, brackets and white space. As in
 * SentenceSplitter, an ellipsis (`..`, `...` or U+2026) is not a sentence end.
 */
const SENTENCE_END_RE = /(?:[?!]|(?<!\.)\.)["'\u201D\u2019)\]}\s]*$/;
const CURLY_APOSTROPHE_RE = /[\u2018\u2019]/g;

/** Short replies that are complete with no punctuation, in lower case. */
const COMPLETE_SHORT_REPLIES: ReadonlySet<string> = new Set([
  "sure",
  "sure thing",
  "of course",
  "certainly",
  "absolutely",
  "okay",
  "ok",
  "got it",
  "all right",
  "alright",
  "yes",
  "yeah",
  "yep",
  "no",
  "nope",
  "no problem",
  "no worries",
  "great",
  "perfect",
  "done",
  "thanks",
  "thank you",
  "you're welcome",
  "hi",
  "hello",
  "bye",
  "bye bye",
  "goodbye",
  "take care",
  "see you",
]);

/**
 * Pure G34 detector. Returns true when the full text of a reply has words but no sentence end, for
 * example `That's not an order number from` or `I'm sorry,`. Returns false for an empty text (the
 * empty reply has its own rule, row 22) and for a complete short reply such as `Sure`.
 */
export function isCutReply(replyText: string): boolean {
  const text = replyText.trim();
  if (text === "" || SENTENCE_END_RE.test(text)) {
    return false;
  }
  return !COMPLETE_SHORT_REPLIES.has(text.replace(CURLY_APOSTROPHE_RE, "'").toLowerCase());
}
