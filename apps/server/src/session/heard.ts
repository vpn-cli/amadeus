import type { SentenceRecord } from "./types.js";

export interface ComputeHeardPrefixInput {
  readonly sentences: readonly SentenceRecord[];
  readonly sentence1AudioMs: number | null;
  readonly replyAudioMsTotal: number | null;
  readonly playedMs: number;
  readonly ackSentForTurn: boolean;
  readonly ackClipBytes: number;
  readonly msPerChar: number;
}

export interface HeardPrefixResult {
  readonly text: string;
  readonly replyPlayedMs: number;
  readonly heardEstimated: boolean;
}

const PCM_24K_BYTES_PER_MS = 48;

function cutToWordBoundary(sentence: string, charCount: number): string {
  if (charCount <= 0) {
    return "";
  }
  if (charCount >= sentence.length) {
    return sentence;
  }

  const rawPrefix = sentence.slice(0, charCount);
  const nextChar = sentence.charAt(charCount);

  if (/\s/.test(nextChar)) {
    return rawPrefix.trimEnd();
  }

  // Cutting mid-word: step back to the end of the last completed word.
  const trimmed = rawPrefix.trimEnd();
  if (trimmed.length < rawPrefix.length) {
    return trimmed;
  }

  let lastWs = -1;
  for (let i = rawPrefix.length - 1; i >= 0; i -= 1) {
    if (/\s/.test(rawPrefix.charAt(i))) {
      lastWs = i;
      break;
    }
  }
  if (lastWs < 0) {
    return "";
  }
  return rawPrefix.slice(0, lastWs).trimEnd();
}

function computeDurations(
  sentences: readonly SentenceRecord[],
  sentence1AudioMs: number | null,
  replyAudioMsTotal: number | null,
  replyPlayedMs: number,
  msPerChar: number,
): { readonly durations: readonly number[]; readonly heardEstimated: boolean } {
  if (replyAudioMsTotal !== null && sentence1AudioMs !== null) {
    // Case a: Sentence 1 exact; Sentences 2..N proportional over remaining audio ms.
    const tailMs = Math.max(0, replyAudioMsTotal - sentence1AudioMs);
    let tailChars = 0;
    for (let i = 1; i < sentences.length; i += 1) {
      tailChars += sentences[i]!.text.length;
    }
    const durations = sentences.map((s, idx) => {
      if (idx === 0) {
        return sentence1AudioMs;
      }
      return tailChars > 0 ? (tailMs * s.text.length) / tailChars : 0;
    });
    return { durations, heardEstimated: false };
  }

  if (replyAudioMsTotal !== null) {
    // Case b: Total reply audio known without early Sentence 1 flush.
    let totalChars = 0;
    for (const s of sentences) {
      totalChars += s.text.length;
    }
    const durations = sentences.map((s) =>
      totalChars > 0 ? (replyAudioMsTotal * s.text.length) / totalChars : 0,
    );
    return { durations, heardEstimated: false };
  }

  // Case c: TTS_DONE not yet arrived.
  if (sentence1AudioMs !== null) {
    // [DECIDED G5] Exact when replyPlayedMs <= sentence1AudioMs (msPerChar not used).
    if (replyPlayedMs <= sentence1AudioMs || sentences.length === 1) {
      const durations = sentences.map((s, idx) =>
        idx === 0 ? sentence1AudioMs : s.text.length * msPerChar,
      );
      return { durations, heardEstimated: false };
    }
    const durations = sentences.map((s, idx) =>
      idx === 0 ? sentence1AudioMs : s.text.length * msPerChar,
    );
    return { durations, heardEstimated: true };
  }

  const durations = sentences.map((s) => s.text.length * msPerChar);
  return { durations, heardEstimated: true };
}

/**
 * Computes the heard display-text prefix on barge-in per DESIGN.md §7.2, N3, and G5.
 */
export function computeHeardPrefix(
  input: ComputeHeardPrefixInput,
): HeardPrefixResult {
  const ackMs = input.ackSentForTurn
    ? input.ackClipBytes / PCM_24K_BYTES_PER_MS
    : 0;
  const replyPlayedMs = Math.max(0, input.playedMs - ackMs);

  if (replyPlayedMs <= 0 || input.sentences.length === 0) {
    return {
      text: "",
      replyPlayedMs,
      heardEstimated: false,
    };
  }

  const { durations, heardEstimated } = computeDurations(
    input.sentences,
    input.sentence1AudioMs,
    input.replyAudioMsTotal,
    replyPlayedMs,
    input.msPerChar,
  );

  const kept: string[] = [];
  let elapsed = 0;

  for (let i = 0; i < input.sentences.length; i += 1) {
    const sentence = input.sentences[i]!.text;
    const dur = durations[i] ?? 0;
    const endMs = elapsed + dur;

    if (endMs <= replyPlayedMs) {
      kept.push(sentence);
      elapsed = endMs;
      continue;
    }

    const intoMs = replyPlayedMs - elapsed;
    if (intoMs > 0 && dur > 0) {
      const charCount = Math.floor(sentence.length * (intoMs / dur));
      const cut = cutToWordBoundary(sentence, charCount);
      if (cut.length > 0) {
        kept.push(`${cut}...`);
      }
    }
    break;
  }

  return {
    text: kept.join(" "),
    replyPlayedMs,
    heardEstimated,
  };
}
