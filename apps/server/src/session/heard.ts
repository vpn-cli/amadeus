import type { AckSource, SentenceRecord } from "./types.js";

export interface ComputeHeardPrefixInput {
  readonly sentences: readonly SentenceRecord[];
  readonly sentence1AudioMs: number | null;
  readonly replyAudioMsTotal: number | null;
  readonly playedMs: number;
  readonly ackSentForTurn: boolean;
  readonly ackSource: AckSource | null;
  readonly modelAckText: string | null;
  readonly ackAudioMs: number | null;
  readonly ackClipBytes: number;
  readonly msPerChar: number;
}

export interface HeardPrefixResult {
  readonly text: string;
  readonly ackText: string;
  readonly replyText: string;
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

function computeReplyHeardText(
  sentences: readonly SentenceRecord[],
  sentence1AudioMs: number | null,
  replyAudioMsTotal: number | null,
  replyPlayedMs: number,
  msPerChar: number,
): { readonly replyText: string; readonly heardEstimated: boolean } {
  if (replyPlayedMs <= 0 || sentences.length === 0) {
    return { replyText: "", heardEstimated: false };
  }

  const { durations, heardEstimated } = computeDurations(
    sentences,
    sentence1AudioMs,
    replyAudioMsTotal,
    replyPlayedMs,
    msPerChar,
  );

  const kept: string[] = [];
  let elapsed = 0;

  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i]!.text;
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
    replyText: kept.join(" "),
    heardEstimated,
  };
}

/**
 * Computes the heard display-text prefix on barge-in per DESIGN.md §7.2, N3, G5, G16, and A10.
 */
export function computeHeardPrefix(
  input: ComputeHeardPrefixInput,
): HeardPrefixResult {
  if (
    input.ackSentForTurn &&
    input.ackSource === "model" &&
    input.modelAckText !== null &&
    input.modelAckText.trim() !== ""
  ) {
    if (input.playedMs <= 0) {
      return {
        text: "",
        ackText: "",
        replyText: "",
        replyPlayedMs: 0,
        heardEstimated: false,
      };
    }

    const ackEstimated = input.ackAudioMs === null;
    const ackDurMs =
      input.ackAudioMs ?? input.modelAckText.length * input.msPerChar;

    if (input.playedMs < ackDurMs) {
      const charCount =
        ackDurMs > 0
          ? Math.floor(input.modelAckText.length * (input.playedMs / ackDurMs))
          : 0;
      const cut = cutToWordBoundary(input.modelAckText, charCount);
      const ackText = cut.length > 0 ? `${cut}...` : "";
      return {
        text: ackText,
        ackText,
        replyText: "",
        replyPlayedMs: 0,
        heardEstimated: ackEstimated,
      };
    }

    const ackText = input.modelAckText;
    const replyPlayedMs = Math.max(0, input.playedMs - ackDurMs);
    const reply = computeReplyHeardText(
      input.sentences,
      input.sentence1AudioMs,
      input.replyAudioMsTotal,
      replyPlayedMs,
      input.msPerChar,
    );
    const text =
      reply.replyText.length > 0 ? `${ackText} ${reply.replyText}` : ackText;
    return {
      text,
      ackText,
      replyText: reply.replyText,
      replyPlayedMs,
      heardEstimated: ackEstimated || reply.heardEstimated,
    };
  }

  const ackMs =
    input.ackSentForTurn && input.ackSource !== "model"
      ? input.ackClipBytes / PCM_24K_BYTES_PER_MS
      : 0;
  const replyPlayedMs = Math.max(0, input.playedMs - ackMs);
  const reply = computeReplyHeardText(
    input.sentences,
    input.sentence1AudioMs,
    input.replyAudioMsTotal,
    replyPlayedMs,
    input.msPerChar,
  );

  return {
    text: reply.replyText,
    ackText: "",
    replyText: reply.replyText,
    replyPlayedMs,
    heardEstimated: reply.heardEstimated,
  };
}
