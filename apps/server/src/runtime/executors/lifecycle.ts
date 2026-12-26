import type {
  LlmAdapter,
  SttSession,
  TtsSession,
  VadSegmenter,
} from "../../adapters/types.js";
import type { Effect } from "../../session/types.js";
import { startSttReader } from "./audio.js";
import {
  toStageErrorDetails,
  type RuntimeExecutorContext,
} from "./context.js";
import {
  closeTurnDetector,
  openPolicyVadSegmenter,
  openTurnDetector,
} from "./turn-detector.js";

const WS_PING_INTERVAL_MS = 5000;

type PrewarmableLlmAdapter = LlmAdapter & {
  prewarm?: (signal?: AbortSignal) => Promise<void>;
};

/**
 * Pre-warms VAD, STT, TTS, and LLM providers in parallel with one retry on failure.
 * With turnDetection, the VAD is the policy segmenter on turnDetection.vadAdapter,
 * and the detector session opens 1 time with no second try.
 */
export function runPrewarm(ctx: RuntimeExecutorContext): void {
  const turnDetection = ctx.turnDetection;
  const scoreSource = turnDetection ? openTurnDetector(ctx) : null;
  const openVad = (): Promise<VadSegmenter> =>
    turnDetection && scoreSource
      ? openPolicyVadSegmenter(turnDetection, scoreSource)
      : ctx.vadAdapter.open();
  const prewarmableLlm = ctx.llmAdapters.find(
    (adapter): adapter is PrewarmableLlmAdapter & {
      prewarm: (signal?: AbortSignal) => Promise<void>;
    } => typeof (adapter as PrewarmableLlmAdapter).prewarm === "function",
  );

  const openOnce = async (): Promise<{
    readonly vad: VadSegmenter;
    readonly stt: SttSession;
    readonly tts: TtsSession;
  }> => {
    let vad: VadSegmenter | null = null;
    let stt: SttSession | null = null;
    let tts: TtsSession | null = null;
    const llmAc = prewarmableLlm ? new AbortController() : null;
    if (llmAc) {
      ctx.abortControllers.set("prewarm:llm", llmAc);
    }

    try {
      const results = await Promise.all([
        openVad().then((s) => {
          vad = s;
          return s;
        }),
        ctx.sttAdapter
          .open({ sampleRate: 16000, channels: 1, encoding: "linear16" })
          .then((s) => {
            stt = s;
            return s;
          }),
        ctx.ttsAdapter
          .open({ sampleRate: 24000, channels: 1, encoding: "linear16" })
          .then((s) => {
            tts = s;
            return s;
          }),
        prewarmableLlm && llmAc
          ? prewarmableLlm.prewarm(llmAc.signal)
          : Promise.resolve(),
      ]);
      return { vad: results[0], stt: results[1], tts: results[2] };
    } catch (err) {
      llmAc?.abort();
      await Promise.allSettled([
        vad ? (vad as VadSegmenter).close() : Promise.resolve(),
        stt ? (stt as SttSession).close() : Promise.resolve(),
        tts ? (tts as TtsSession).close() : Promise.resolve(),
      ]);
      throw err;
    } finally {
      if (llmAc) {
        ctx.abortControllers.delete("prewarm:llm");
      }
    }
  };

  void (async () => {
    let opened: {
      readonly vad: VadSegmenter;
      readonly stt: SttSession;
      readonly tts: TtsSession;
    };
    try {
      opened = await openOnce();
    } catch (firstErr) {
      ctx.log.warn({ err: firstErr }, "prewarm_attempt_1_failed");
      if (ctx.isClosed()) {
        closeTurnDetector(ctx);
        return;
      }
      try {
        opened = await openOnce();
      } catch (secondErr) {
        closeTurnDetector(ctx);
        if (ctx.isClosed()) {
          return;
        }
        const details = toStageErrorDetails(secondErr, "session");
        ctx.enqueue({
          type: "PREWARM_FAILED",
          at: ctx.clock.now(),
          stage: details.stage,
          code: details.code,
          message: details.message,
        });
        return;
      }
    }

    if (ctx.isClosed()) {
      closeTurnDetector(ctx);
      await Promise.allSettled([
        opened.vad.close(),
        opened.stt.close(),
        opened.tts.close(),
      ]);
      return;
    }

    ctx.setSessions(opened.vad, opened.stt, opened.tts);
    startSttReader(ctx, opened.stt);
    scheduleWsPing(ctx);
    ctx.enqueue({ type: "PREWARM_DONE", at: ctx.clock.now() });
  })();
}

/**
 * Schedules the recurring 5 s WS ping used to measure client RTT.
 */
export function scheduleWsPing(ctx: RuntimeExecutorContext): void {
  if (ctx.isClosed()) {
    return;
  }
  const cancel = ctx.scheduler.schedule(WS_PING_INTERVAL_MS, () => {
    ctx.setCancelPing(null);
    if (ctx.isClosed()) {
      return;
    }
    ctx.setLastPingSentAt(ctx.clock.now());
    ctx.transport.ping?.();
    scheduleWsPing(ctx);
  });
  ctx.setCancelPing(cancel);
}

/**
 * Schedules a keyed reducer timeout onto the injected TimerScheduler.
 */
export function scheduleTimeout(
  ctx: RuntimeExecutorContext,
  effect: Extract<Effect, { readonly type: "schedule_timeout" }>,
): void {
  ctx.scheduler.scheduleKeyed(
    effect.key,
    effect.gen,
    effect.delayMs,
    (firedGen) => {
      if (ctx.isClosed()) {
        ctx.log.debug(
          { key: effect.key, gen: firedGen },
          "late_timer_dropped",
        );
        return;
      }
      ctx.enqueue({
        type: "TIMEOUT",
        at: ctx.clock.now(),
        key: effect.key,
        gen: firedGen,
        ...(effect.turnId !== undefined ? { turnId: effect.turnId } : {}),
      });
    },
  );
}

/**
 * Cancels a keyed reducer timeout on the injected TimerScheduler.
 */
export function cancelTimeout(
  ctx: RuntimeExecutorContext,
  effect: Extract<Effect, { readonly type: "cancel_timeout" }>,
): void {
  ctx.scheduler.cancelKeyed(effect.key, effect.gen);
}

/**
 * Aborts all in-flight requests and pending reply buffers for a turn.
 */
export function abortTurnRequests(
  ctx: RuntimeExecutorContext,
  turnId: number,
): void {
  const prefix = `${turnId}:`;
  for (const [key, ac] of ctx.abortControllers) {
    if (key.startsWith(prefix)) {
      ac.abort();
      ctx.abortControllers.delete(key);
    }
  }
  for (const key of ctx.pendingReplyTexts.keys()) {
    if (key.startsWith(prefix)) {
      ctx.pendingReplyTexts.delete(key);
    }
  }
  for (const key of ctx.pendingTtsDone.keys()) {
    if (key.startsWith(prefix)) {
      ctx.pendingTtsDone.delete(key);
    }
  }
  ctx.activeReplyKeyByTurn.delete(turnId);
  ctx.lastLlmPhaseAttempt.delete(turnId);
}

/**
 * Aborts every active AbortController across all turns during session close.
 */
export function abortAllControllers(ctx: RuntimeExecutorContext): void {
  for (const ac of ctx.abortControllers.values()) {
    ac.abort();
  }
  ctx.abortControllers.clear();
}

/**
 * Idempotently closes the pre-warmed VAD, STT, and TTS sessions.
 */
export function closeProviders(ctx: RuntimeExecutorContext): void {
  if (ctx.isProvidersClosed()) {
    return;
  }
  ctx.markProvidersClosed();
  closeTurnDetector(ctx);
  const { vad, stt, tts } = ctx.clearSessions();

  if (vad) {
    void vad.close().catch(() => {});
  }
  if (stt) {
    void stt.close().catch(() => {});
  }
  if (tts) {
    void tts.close().catch(() => {});
  }
}
