const BAD_PRE_TOOL_ACK_PATTERN =
  /(?:\b(?:can't|cannot|unable|without|tool|function)\b|\bnot\s+able\b)/i;

/**
 * Pure check for a bad pre-tool ack: true when the text contains "can't", "cannot", "unable",
 * "not able", "without", "tool" or "function" (word boundaries, case-insensitive, straight or
 * curly apostrophes).
 */
export function isBadPreToolAck(text: string): boolean {
  return BAD_PRE_TOOL_ACK_PATTERN.test(text.replace(/[\u2018\u2019]/g, "'"));
}

export interface PreToolAckRow {
  readonly text: string;
  readonly count: number;
  readonly bad: boolean;
}

interface SampleLike {
  readonly content?: unknown;
  readonly toolCalls?: unknown;
}

/**
 * Collects pre-tool texts (the content of samples with at least one tool call), grouped by
 * trimmed text, most frequent first. An empty pre-tool text is the row `""`.
 */
export function collectPreToolAcks(samples: readonly SampleLike[]): readonly PreToolAckRow[] {
  const counts = new Map<string, number>();
  for (const s of samples) {
    if (!Array.isArray(s.toolCalls) || s.toolCalls.length === 0) {
      continue;
    }
    const text = typeof s.content === "string" ? s.content.trim() : "";
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return Array.from(counts, ([text, count]) => ({ text, count, bad: isBadPreToolAck(text) })).sort(
    (a, b) => b.count - a.count || a.text.localeCompare(b.text),
  );
}
