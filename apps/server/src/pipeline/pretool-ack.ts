const BAD_PRE_TOOL_ACK_PATTERN =
  /(?:\b(?:can't|cannot|unable|without|tool|function)\b|\bnot\s+able\b)/i;

/**
 * G24: pure check for a bad pre-tool ack. True when the text contains "can't", "cannot",
 * "unable", "not able", "without", "tool" or "function" (word boundaries, case-insensitive,
 * straight or curly apostrophes). Same rule as `spikes/groq-llm/pretool-ack.ts`.
 */
export function isBadPreToolAck(text: string): boolean {
  return BAD_PRE_TOOL_ACK_PATTERN.test(text.replace(/[\u2018\u2019]/g, "'"));
}
