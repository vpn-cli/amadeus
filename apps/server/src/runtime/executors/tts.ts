import type { TtsAudioChunk, TtsTurn } from "../../adapters/types.js";
import { toSpokenForm } from "../../pipeline/spoken-form.js";
import { countTtsChars } from "../../usage/measure.js";
import { isUsageQuantity, UnitUsage } from "../../usage/unit-usage.js";
import {
  emitStageError,
  getOrCreateAbortController,
  makeRequestKey,
  type RuntimeExecutorContext,
  type TurnReplyStream,
} from "./context.js";

const PCM_BYTES_PER_MS = 48;

/**
 * The TTS usage unit of each TtsTurn. A WeakMap keeps the context type
 * unchanged and frees the unit with the TtsTurn.
 */
const ttsUsageUnits = new WeakMap<TtsTurn, UnitUsage>();

function getTtsUsageUnit(ttsTurn: TtsTurn): UnitUsage {
  let unit = ttsUsageUnits.get(ttsTurn);
  if (!unit) {
    unit = new UnitUsage();
    ttsUsageUnits.set(ttsTurn, unit);
  }
  return unit;
}

/**
 * Adds the characters of one text that went to a TtsTurn to the turn store.
 * Changes memory only. The ack, fallback and goodbye clips do not come here.
 * After the first adapter report of the TtsTurn, the pipeline count adds nothing.
 */
function addTtsCharsUsage(
  ctx: RuntimeExecutorContext,
  turnId: number,
  ttsTurn: TtsTurn,
  text: string,
): void {
  const unit = getTtsUsageUnit(ttsTurn);
  if (unit.source === "adapter") {
    return;
  }
  ctx.turnStore.addUsage({
    turnId,
    stage: "tts",
    adapter: ctx.ttsAdapter.name,
    model: "",
    ttsChars: unit.addPipelineCount(countTtsChars(text)),
  });
}

/**
 * Stores the TTS characters that the adapter reported for one TtsTurn. The
 * last report is the value of the TtsTurn: it replaces the pipeline count and
 * each earlier report. A chunk with no usage, or with a value that is not a
 * usage quantity, is ignored. Changes memory only.
 */
function addTtsReportedUsage(
  ctx: RuntimeExecutorContext,
  turnId: number,
  ttsTurn: TtsTurn,
  chunk: TtsAudioChunk,
): void {
  if (chunk.usage === undefined || !isUsageQuantity(chunk.usage.chars)) {
    return;
  }
  ctx.turnStore.addUsage({
    turnId,
    stage: "tts",
    adapter: ctx.ttsAdapter.name,
    model: "",
    ttsChars: getTtsUsageUnit(ttsTurn).addReport(chunk.usage.chars),
    ttsSource: "adapter",
  });
}

function pushSentenceToTts(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
  stream: TurnReplyStream,
  sentenceText: string,
): void {
  if (!stream.ttsTurn) {
    return;
  }
  const now = ctx.clock.now();
  const idx = stream.nextSentenceIdx;
  stream.nextSentenceIdx += 1;

  ctx.enqueue({
    type: "AGENT_SENTENCE",
    at: now,
    turnId,
    reqGen,
    idx,
    text: sentenceText,
  });

  const knownIds = Array.from(ctx.knownIdsByTurn.get(turnId) ?? []);
  const spoken = toSpokenForm(sentenceText, knownIds).spoken;
  stream.ttsTurn.push(spoken);
  addTtsCharsUsage(ctx, turnId, stream.ttsTurn, spoken);
}

/**
 * Flushes any queued reply sentences from `TurnReplyStream` into the open `TtsTurn`.
 */
export function flushReplyBufferedSentences(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
  stream: TurnReplyStream,
): void {
  if (!stream.startedTts || !stream.ttsTurn || stream.endedTts) {
    return;
  }
  while (stream.bufferedSentences.length > 0) {
    const nextSentence = stream.bufferedSentences.shift()!;
    pushSentenceToTts(ctx, turnId, reqGen, stream, nextSentence);
  }
}

/**
 * Ends the active reply TTS turn after flushing any remaining buffered sentences.
 */
export function runFlushChunker(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
): void {
  const key = makeRequestKey(turnId, reqGen);
  const stream = ctx.replyStreams.get(key);
  if (!stream) {
    return;
  }
  flushReplyBufferedSentences(ctx, turnId, reqGen, stream);
  if (stream.ttsTurn && !stream.endedTts) {
    stream.endedTts = true;
    try {
      stream.ttsTurn.end();
    } catch (err) {
      emitStageError(ctx, "tts", err, { turnId, reqGen });
    }
  }
}

/**
 * Opens a reply TTS turn, forwards buffered/streamed sentences in spoken form,
 * and consumes TTS PCM chunks into AudioSink.
 */
export function runStreamLlmTokens(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
): void {
  const key = makeRequestKey(turnId, reqGen);
  let stream = ctx.replyStreams.get(key);
  if (!stream) {
    const legacyText = ctx.pendingReplyTexts.get(key) ?? "";
    ctx.pendingReplyTexts.delete(key);
    stream = {
      bufferedSentences: legacyText.length > 0 ? [legacyText] : [],
      ttsTurn: null,
      nextSentenceIdx: 0,
      startedTts: false,
      endedTts: false,
    };
    ctx.replyStreams.set(key, stream);
  }

  const tts = ctx.getTtsSession();
  if (!tts) {
    emitStageError(ctx, "tts", new Error("TTS session not open"), {
      turnId,
      reqGen,
    });
    return;
  }

  const now = ctx.clock.now();
  const ac = getOrCreateAbortController(ctx, turnId, reqGen);
  ctx.activeReplyKeyByTurn.set(turnId, key);

  let ttsTurn;
  try {
    ctx.turnTimer.recordFirstSentenceToTts(turnId, now);
    ctx.turnTimer.recordFirstFlushSent(turnId, now);
    ttsTurn = tts.startTurn(turnId, ac.signal);
    stream.ttsTurn = ttsTurn;
    stream.startedTts = true;
    flushReplyBufferedSentences(ctx, turnId, reqGen, stream);
  } catch (err) {
    emitStageError(ctx, "tts", err, { turnId, reqGen });
    return;
  }

  ctx.enqueue({ type: "TTS_FIRST_FLUSH", at: now, turnId, reqGen });

  void (async () => {
    let totalReplyBytes = 0;
    let emittedFirstFlushed = false;
    try {
      for await (const chunk of ttsTurn.audio) {
        if (ctx.isClosed() || ac.signal.aborted) {
          return;
        }
        const chunkAt = ctx.clock.now();
        if (chunk.type === "audio" && chunk.pcm24k) {
          totalReplyBytes += chunk.pcm24k.byteLength;
          ctx.enqueue({
            type: "TTS_AUDIO_CHUNK",
            at: chunkAt,
            turnId,
            reqGen,
            segment: "reply",
          });
          ctx.audioSink.enqueuePcm(turnId, "reply", chunk.pcm24k);
        } else if (chunk.type === "flushed") {
          addTtsReportedUsage(ctx, turnId, ttsTurn, chunk);
          if (!emittedFirstFlushed) {
            emittedFirstFlushed = true;
            ctx.enqueue({
              type: "TTS_FLUSHED",
              at: chunkAt,
              turnId,
              reqGen,
              segment: "reply",
              sentenceIdx: 0,
              audioMs: totalReplyBytes / PCM_BYTES_PER_MS,
            });
          }
        }
      }
      if (ctx.isClosed() || ac.signal.aborted) {
        return;
      }
      const doneAt = ctx.clock.now();
      if (ctx.replyFirstSent.has(key)) {
        ctx.enqueue({
          type: "TTS_DONE",
          at: doneAt,
          turnId,
          reqGen,
          totalBytes: totalReplyBytes,
        });
      } else {
        ctx.pendingTtsDone.set(key, totalReplyBytes);
      }
    } catch (err) {
      if (!ctx.isClosed() && !ac.signal.aborted) {
        emitStageError(ctx, "tts", err, { turnId, reqGen });
      }
    }
  })();
}

/**
 * Synthesizes spoken pre-tool ack text on the active TTS session using G17 spoken form.
 */
export function runAckTts(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
  text: string,
): void {
  const tts = ctx.getTtsSession();
  if (!tts) {
    emitStageError(ctx, "tts", new Error("TTS session not open"), {
      turnId,
      reqGen,
    });
    return;
  }
  const ackKey = `${turnId}:ack`;
  let ac = ctx.abortControllers.get(ackKey);
  if (!ac) {
    ac = new AbortController();
    ctx.abortControllers.set(ackKey, ac);
  }
  const knownIds = Array.from(ctx.knownIdsByTurn.get(turnId) ?? []);
  const spokenText = toSpokenForm(text, knownIds).spoken;

  let ttsTurn;
  try {
    ttsTurn = tts.startTurn(turnId, ac.signal);
    ttsTurn.push(spokenText);
    addTtsCharsUsage(ctx, turnId, ttsTurn, spokenText);
    ttsTurn.end();
  } catch (err) {
    emitStageError(ctx, "tts", err, { turnId, reqGen });
    return;
  }

  void (async () => {
    let ackBytes = 0;
    try {
      for await (const chunk of ttsTurn.audio) {
        if (ctx.isClosed() || ac.signal.aborted) {
          return;
        }
        const chunkAt = ctx.clock.now();
        if (chunk.type === "audio" && chunk.pcm24k) {
          ackBytes += chunk.pcm24k.byteLength;
          ctx.enqueue({
            type: "TTS_AUDIO_CHUNK",
            at: chunkAt,
            turnId,
            reqGen,
            segment: "ack",
          });
          ctx.audioSink.enqueuePcm(turnId, "ack", chunk.pcm24k);
        } else if (chunk.type === "flushed") {
          addTtsReportedUsage(ctx, turnId, ttsTurn, chunk);
          ctx.enqueue({
            type: "TTS_FLUSHED",
            at: chunkAt,
            turnId,
            reqGen,
            segment: "ack",
            sentenceIdx: 0,
            audioMs: ackBytes / PCM_BYTES_PER_MS,
          });
        }
      }
    } catch (err) {
      if (!ctx.isClosed() && !ac.signal.aborted) {
        emitStageError(ctx, "tts", err, { turnId, reqGen });
      }
    }
  })();
}
