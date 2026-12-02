import {
  emitStageError,
  getOrCreateAbortController,
  makeRequestKey,
  type RuntimeExecutorContext,
} from "./context.js";

const PCM_BYTES_PER_MS = 48;

/**
 * Streams reply text into the TTS turn, forwards chunks to AudioSink, and emits TTS events.
 */
export function runStreamLlmTokens(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
): void {
  const key = makeRequestKey(turnId, reqGen);
  const text = ctx.pendingReplyTexts.get(key) ?? "";
  ctx.pendingReplyTexts.delete(key);

  const tts = ctx.getTtsSession();
  if (!tts) {
    emitStageError(ctx, "tts", new Error("TTS session not open"), {
      turnId,
      reqGen,
    });
    return;
  }

  const now = ctx.clock.now();
  ctx.enqueue({
    type: "AGENT_SENTENCE",
    at: now,
    turnId,
    reqGen,
    idx: 0,
    text,
  });

  const ac = getOrCreateAbortController(ctx, turnId, reqGen);
  ctx.activeReplyKeyByTurn.set(turnId, key);

  let ttsTurn;
  try {
    ctx.turnTimer.recordFirstSentenceToTts(turnId, now);
    ctx.turnTimer.recordFirstFlushSent(turnId, now);
    ttsTurn = tts.startTurn(turnId, ac.signal);
    ttsTurn.push(text);
    ttsTurn.end();
  } catch (err) {
    emitStageError(ctx, "tts", err, { turnId, reqGen });
    return;
  }

  ctx.enqueue({ type: "TTS_FIRST_FLUSH", at: now, turnId, reqGen });
  ctx.enqueue({
    type: "LLM_DONE",
    at: now,
    turnId,
    reqGen,
    speakableChars: text.length,
    hasToolCall: false,
  });

  void (async () => {
    let totalReplyBytes = 0;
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
 * Synthesizes spoken pre-tool ack text on the active TTS session.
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
  const ac = getOrCreateAbortController(ctx, turnId, reqGen);
  let ttsTurn;
  try {
    ttsTurn = tts.startTurn(turnId, ac.signal);
    ttsTurn.push(text);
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
