import {
  cutSpokenToCaption,
  toSpokenForm,
  type SpokenFormResult,
} from "../pipeline/spoken-form.js";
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
  readonly knownIds?: readonly string[];
}

export interface HeardPrefixResult {
  readonly text: string;
  readonly ackText: string;
  readonly replyText: string;
  readonly replyPlayedMs: number;
  readonly heardEstimated: boolean;
}

const PCM_24K_BYTES_PER_MS = 48;

function computeDurations(
  spokenSentences: readonly SpokenFormResult[],
  sentence1AudioMs: number | null,
  replyAudioMsTotal: number | null,
  replyPlayedMs: number,
  msPerChar: number,
): { readonly durations: readonly number[]; readonly heardEstimated: boolean } {
  if (replyAudioMsTotal !== null && sentence1AudioMs !== null) {
    // Case a: Sentence 1 exact; Sentences 2..N proportional over remaining audio ms by spoken length.
    const tailMs = Math.max(0, replyAudioMsTotal - sentence1AudioMs);
    let tailChars = 0;
    for (let i = 1; i < spokenSentences.length; i += 1) {
      tailChars += spokenSentences[i]!.spoken.length;
    }
    const durations = spokenSentences.map((s, idx) => {
      if (idx === 0) {
        return sentence1AudioMs;
      }
      return tailChars > 0 ? (tailMs * s.spoken.length) / tailChars : 0;
    });
    return { durations, heardEstimated: false };
  }

  if (replyAudioMsTotal !== null) {
    // Case b: Total reply audio known without early Sentence 1 flush.
    let totalChars = 0;
    for (const s of spokenSentences) {
      totalChars += s.spoken.length;
    }
    const durations = spokenSentences.map((s) =>
      totalChars > 0 ? (replyAudioMsTotal * s.spoken.length) / totalChars : 0,
    );
    return { durations, heardEstimated: false };
  }

  // Case c: TTS_DONE not yet arrived.
  if (sentence1AudioMs !== null) {
    // [DECIDED G5] Exact when replyPlayedMs <= sentence1AudioMs (msPerChar not used).
    if (replyPlayedMs <= sentence1AudioMs || spokenSentences.length === 1) {
      const durations = spokenSentences.map((s, idx) =>
        idx === 0 ? sentence1AudioMs : s.spoken.length * msPerChar,
      );
      return { durations, heardEstimated: false };
    }
    const durations = spokenSentences.map((s, idx) =>
      idx === 0 ? sentence1AudioMs : s.spoken.length * msPerChar,
    );
    return { durations, heardEstimated: true };
  }

  const durations = spokenSentences.map((s) => s.spoken.length * msPerChar);
  return { durations, heardEstimated: true };
}

function computeReplyHeardText(
  sentences: readonly SentenceRecord[],
  sentence1AudioMs: number | null,
  replyAudioMsTotal: number | null,
  replyPlayedMs: number,
  msPerChar: number,
  knownIds: readonly string[],
): { readonly replyText: string; readonly heardEstimated: boolean } {
  if (replyPlayedMs <= 0 || sentences.length === 0) {
    return { replyText: "", heardEstimated: false };
  }

  const spokenSentences = sentences.map((s) => toSpokenForm(s.text, knownIds));

  const { durations, heardEstimated } = computeDurations(
    spokenSentences,
    sentence1AudioMs,
    replyAudioMsTotal,
    replyPlayedMs,
    msPerChar,
  );

  const kept: string[] = [];
  let elapsed = 0;

  for (let i = 0; i < spokenSentences.length; i += 1) {
    const spoken = spokenSentences[i]!;
    const dur = durations[i] ?? 0;
    const endMs = elapsed + dur;

    if (endMs <= replyPlayedMs) {
      kept.push(spoken.caption);
      elapsed = endMs;
      continue;
    }

    const intoMs = replyPlayedMs - elapsed;
    if (intoMs > 0 && dur > 0) {
      const charCount = Math.floor(spoken.spoken.length * (intoMs / dur));
      const cut = cutSpokenToCaption(spoken, charCount);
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
 * Computes the heard display-text prefix on barge-in per DESIGN.md §7.2, N3, G5, G16, G17, and A10.
 */
export function computeHeardPrefix(
  input: ComputeHeardPrefixInput,
): HeardPrefixResult {
  const knownIds = input.knownIds ?? [];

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

    const ackSpoken = toSpokenForm(input.modelAckText, knownIds);
    const ackEstimated = input.ackAudioMs === null;
    const ackDurMs =
      input.ackAudioMs ?? ackSpoken.spoken.length * input.msPerChar;

    if (input.playedMs < ackDurMs) {
      const charCount =
        ackDurMs > 0
          ? Math.floor(ackSpoken.spoken.length * (input.playedMs / ackDurMs))
          : 0;
      const cut = cutSpokenToCaption(ackSpoken, charCount);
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
      knownIds,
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
    knownIds,
  );

  return {
    text: reply.replyText,
    ackText: "",
    replyText: reply.replyText,
    replyPlayedMs,
    heardEstimated: reply.heardEstimated,
  };
}
