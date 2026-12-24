import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { createGenClipsTtsAdapter } from "../../scripts/gen-clips.js";
import { buildApp } from "../app.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { SystemClock } from "../runtime/clock.js";
import { SessionRuntime } from "../runtime/session-runtime.js";
import { NodeTimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore } from "../runtime/turn-store.js";
import {
  prepareAgentAdapters,
  resolveAdapterSelection,
  resolveTtsVoice,
  TtsVoiceSchema,
} from "./factory.js";
import { loadAgentErrorClip } from "./clips/file.js";
import { DEFAULT_TTS_MODEL, DeepgramTtsAdapter } from "./tts/deepgram.js";
import { SileroModelCache, type SileroInferenceRunner } from "./vad/silero.js";
import { buildSessionConfigSnapshot } from "../db/turn-store.js";

function createTestLogger() {
  const warnings: Array<{ readonly obj: unknown; readonly msg?: string | undefined }> = [];
  const logger = {
    warn: (obj: unknown, msg?: string) => warnings.push({ obj, msg }),
  } as unknown as FastifyBaseLogger;
  return { logger, warnings };
}

describe("adapter factory (I9)", () => {
  it("defaults VOICE_ADAPTERS to fake across all stages", () => {
    expect(resolveAdapterSelection({})).toEqual({
      mode: "fake",
      vad: "fake",
      stt: "fake",
      llm: "fake",
      tts: "fake",
    });
  });

  it("expands VOICE_ADAPTERS=real and lets per-stage *_PROVIDER vars override", () => {
    expect(
      resolveAdapterSelection({
        VOICE_ADAPTERS: "real",
        LLM_PROVIDER: "fake",
      }),
    ).toEqual({
      mode: "real",
      vad: "silero",
      stt: "deepgram",
      llm: "fake",
      tts: "deepgram",
    });

    expect(
      resolveAdapterSelection({
        VOICE_ADAPTERS: "fake",
        VAD_PROVIDER: "silero",
        STT_PROVIDER: "deepgram",
      }),
    ).toEqual({
      mode: "fake",
      vad: "silero",
      stt: "deepgram",
      llm: "fake",
      tts: "fake",
    });
  });

  it("fails at startup when a real stage lacks its required API key and never prints values", () => {
    const secretGroq = "gsk_super_secret_do_not_print";
    expect(() =>
      prepareAgentAdapters({
        env: { STT_PROVIDER: "deepgram", GROQ_API_KEY: secretGroq },
      }),
    ).toThrow(/DEEPGRAM_API_KEY/);

    try {
      prepareAgentAdapters({
        env: { LLM_PROVIDER: "groq", DEEPGRAM_API_KEY: "dg_secret_value" },
      });
      throw new Error("Expected missing GROQ_API_KEY error");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain("GROQ_API_KEY");
      expect(msg).not.toContain("dg_secret_value");
    }
  });

  it("filters Gemini entries out of SessionConfig.llmModels once and logs skipped entries", () => {
    const { logger, warnings } = createTestLogger();
    const prepared = prepareAgentAdapters({
      env: { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-groq-key" },
      logger,
    });

    expect(prepared.sessionConfig.llmModels.every((m) => m.provider === "groq")).toBe(true);
    expect(prepared.sessionConfig.llmModels).toHaveLength(3);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.msg).toBe("skipped_unsupported_llm_models");
    expect(warnings[0]!.obj).toEqual({
      skippedModels: [
        { provider: "gemini", model: "models/gemini-3.5-flash-lite" },
      ],
    });
  });

  it("builds fake adapters in default mode without API keys", () => {
    const prepared = prepareAgentAdapters({ env: {} });
    const clock = new SystemClock();
    const scheduler = new NodeTimerScheduler();
    const bundle = prepared.createAdapters({
      sessionId: "s-1",
      clock,
      scheduler,
      config: prepared.sessionConfig,
    });

    expect(bundle.vadAdapter.name).toBe("fake-vad");
    expect(bundle.sttAdapter.name).toBe("fake-stt");
    expect(bundle.llmAdapters[0]?.name).toBe("fake-llm");
    expect(bundle.ttsAdapter.name).toBe("fake-tts");
    expect(bundle.agentErrorClip).toBeUndefined();

    const sileroOnly = prepareAgentAdapters({ env: { VAD_PROVIDER: "silero" } });
    const sileroBundle = sileroOnly.createAdapters({
      sessionId: "s-2",
      clock,
      scheduler,
      config: sileroOnly.sessionConfig,
    });
    expect(sileroBundle.vadAdapter.name).toBe("silero-vad");

    const sttOnly = prepareAgentAdapters({
      env: { STT_PROVIDER: "deepgram", DEEPGRAM_API_KEY: "dg-key" },
    });
    const sttBundle = sttOnly.createAdapters({
      sessionId: "s-3",
      clock,
      scheduler,
      config: sttOnly.sessionConfig,
    });
    expect(sttBundle.sttAdapter.name).toBe("deepgram-nova-3");

    const llmOnly = prepareAgentAdapters({
      env: { LLM_PROVIDER: "groq", GROQ_API_KEY: "groq-key" },
    });
    const llmBundle = llmOnly.createAdapters({
      sessionId: "s-4",
      clock,
      scheduler,
      config: llmOnly.sessionConfig,
    });
    expect(llmBundle.llmAdapters.map((a) => `${a.name}:${a.model}`)).toEqual([
      "groq:qwen/qwen3.8-27b",
      "groq:openai/gpt-oss-120b",
      "groq:openai/gpt-oss-20b",
    ]);
    expect(llmBundle.toolExecutor.definitions.map((d) => d.name)).toEqual([
      "get_order_status",
    ]);

    const ttsOnly = prepareAgentAdapters({
      env: { TTS_PROVIDER: "deepgram", DEEPGRAM_API_KEY: "dg-key" },
    });
    const ttsBundle = ttsOnly.createAdapters({
      sessionId: "s-5",
      clock,
      scheduler,
      config: ttsOnly.sessionConfig,
    });
    expect(ttsBundle.ttsAdapter.name).toBe("deepgram-aura-2");
    expect(ttsBundle.clipSource?.getClip("ack").byteLength).toBe(35_816);
    expect(ttsBundle.clipSource?.getClip("fallback").byteLength).toBe(124_198);
    expect(ttsBundle.clipSource?.getClip("goodbye").byteLength).toBe(37_312);
    expect(ttsBundle.agentErrorClip).toEqual(loadAgentErrorClip());
  });

  it("preloads the Silero model once, and the VAD of each call uses the loaded model", async () => {
    const loads: string[] = [];
    const runner: SileroInferenceRunner = {
      run: () => Promise.reject(new Error("not used in this test")),
    };
    const sileroModelCache = new SileroModelCache(async (modelPath) => {
      loads.push(modelPath);
      return runner;
    });
    const prepared = prepareAgentAdapters({
      env: { VAD_PROVIDER: "silero" },
      sileroModelCache,
    });

    await expect(prepared.preloadModels()).resolves.toEqual(["silero-vad"]);
    expect(loads).toHaveLength(1);

    for (const sessionId of ["s-1", "s-2"]) {
      const bundle = prepared.createAdapters({
        sessionId,
        clock: new SystemClock(),
        scheduler: new NodeTimerScheduler(),
        config: prepared.sessionConfig,
      });
      const vad = await bundle.vadAdapter.open();
      await vad.close();
    }
    expect(loads).toHaveLength(1);
  });

  it("loads no model in the preload when the VAD is fake", async () => {
    const loads: string[] = [];
    const sileroModelCache = new SileroModelCache(async (modelPath) => {
      loads.push(modelPath);
      throw new Error("must not load");
    });
    const prepared = prepareAgentAdapters({ env: {}, sileroModelCache });

    await expect(prepared.preloadModels()).resolves.toEqual([]);
    expect(loads).toEqual([]);
  });

  it("loads the Silero model in buildApp and logs models_preloaded with the load time", async () => {
    const logEntries: Array<Record<string, unknown>> = [];
    const app = await buildApp({
      voiceMode: "agent",
      agentOptions: { env: { VAD_PROVIDER: "silero" } },
      logger: {
        level: "info",
        stream: {
          write(chunk: string) {
            logEntries.push(JSON.parse(chunk) as Record<string, unknown>);
          },
        },
      },
    });
    try {
      const preloaded = logEntries.filter((entry) => entry.msg === "models_preloaded");
      expect(preloaded).toHaveLength(1);
      expect(preloaded[0]?.models).toEqual(["silero-vad"]);
      expect(preloaded[0]?.load_ms).toEqual(expect.any(Number));
    } finally {
      await app.close();
    }
  });

  it("logs no models_preloaded line in buildApp when the VAD is fake", async () => {
    const logEntries: Array<Record<string, unknown>> = [];
    const app = await buildApp({
      voiceMode: "agent",
      agentOptions: { env: {} },
      logger: {
        level: "info",
        stream: {
          write(chunk: string) {
            logEntries.push(JSON.parse(chunk) as Record<string, unknown>);
          },
        },
      },
    });
    try {
      expect(logEntries.some((entry) => entry.msg === "models_preloaded")).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("stops buildApp at startup when a real stage lacks its API key", async () => {
    await expect(
      buildApp({
        logger: false,
        voiceMode: "agent",
        agentOptions: { env: { STT_PROVIDER: "deepgram" } },
      }),
    ).rejects.toThrow(/DEEPGRAM_API_KEY/);
  });

  it("completes a turn when VAD_PROVIDER=silero runs with factory fake STT/LLM/TTS (J1.1)", async () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const wavPath = path.resolve(
      __dirname,
      "../../../../fixtures/audio/speech-normal.wav",
    );
    const wav = parseWav(new Uint8Array(await readFile(wavPath)));
    const pcm = new Uint8Array(wav.samples.byteLength);
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    for (let i = 0; i < wav.samples.length; i += 1) {
      view.setInt16(i * 2, wav.samples[i] ?? 0, true);
    }

    const prepared = prepareAgentAdapters({
      env: {
        VOICE_ADAPTERS: "fake",
        VAD_PROVIDER: "silero",
      },
    });
    const clock = new SystemClock();
    const scheduler = new NodeTimerScheduler();
    const turnStore = new InMemoryTurnStore();
    const bundle = prepared.createAdapters({
      sessionId: "s-silero-fake-stt",
      clock,
      scheduler,
      config: prepared.sessionConfig,
    });

    const sentAudioEndTurnIds: number[] = [];
    const logger = {
      level: "silent",
      child: () => logger,
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as FastifyBaseLogger;

    const runtime = new SessionRuntime({
      sessionId: "s-silero-fake-stt",
      config: prepared.sessionConfig,
      clock,
      scheduler,
      logger,
      vadAdapter: bundle.vadAdapter,
      sttAdapter: bundle.sttAdapter,
      llmAdapters: bundle.llmAdapters,
      ttsAdapter: bundle.ttsAdapter,
      toolExecutor: bundle.toolExecutor,
      clipSource: bundle.clipSource!,
      turnStore,
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => {
          if (ev.type === "agent_audio_end") {
            sentAudioEndTurnIds.push(ev.turn_id);
            runtime.handlePlaybackDone(ev.turn_id, ev.total_bytes / 48);
          }
        },
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
    });

    runtime.startSession("UTC", 1);
    const waitUntil = async (pred: () => boolean, timeoutMs = 5000) => {
      const start = Date.now();
      while (!pred()) {
        if (Date.now() - start > timeoutMs) {
          throw new Error("Timed out waiting for condition");
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    await waitUntil(() => runtime.state.state === "LISTENING");

    // Stream frames 0..240 (0..4800 ms) covering utterance 1 (1619..3950 ms + 576 ms VAD end).
    for (let seq = 0; seq < 240; seq += 1) {
      runtime.handleMicFrame(
        pcm.subarray(seq * MIC_FRAME_BYTES, (seq + 1) * MIC_FRAME_BYTES),
      );
      await new Promise((r) => setTimeout(r, 2));
    }

    await waitUntil(() => turnStore.metrics.length === 1);
    expect(sentAudioEndTurnIds).toHaveLength(1);
    expect(turnStore.turns.some((t) => t.role === "user" && t.text === "Hello.")).toBe(true);
    expect(turnStore.metrics[0]?.outcome).toBe("ok");
    runtime.close();
  }, 15_000);

  it("wires the same TTS_VOICE config into both DeepgramTtsAdapter and scripts/gen-clips.ts (K4)", () => {
    const clock = new SystemClock();
    const scheduler = new NodeTimerScheduler();

    const defaultEnv = {
      TTS_PROVIDER: "deepgram",
      DEEPGRAM_API_KEY: "dg-key",
      TTS_VOICE: "   ",
    };
    const defaultPrepared = prepareAgentAdapters({ env: defaultEnv });
    const defaultBundle = defaultPrepared.createAdapters({
      sessionId: "s-tts-default",
      clock,
      scheduler,
      config: defaultPrepared.sessionConfig,
    });
    const defaultGen = createGenClipsTtsAdapter({
      apiKey: "dg-key",
      env: defaultEnv,
    });

    expect(defaultBundle.ttsAdapter).toBeInstanceOf(DeepgramTtsAdapter);
    expect((defaultBundle.ttsAdapter as DeepgramTtsAdapter).model).toBe(
      DEFAULT_TTS_MODEL,
    );
    expect(defaultGen.model).toBe(DEFAULT_TTS_MODEL);
    expect(defaultGen.model).toBe(
      (defaultBundle.ttsAdapter as DeepgramTtsAdapter).model,
    );

    const customEnv = {
      TTS_PROVIDER: "deepgram",
      DEEPGRAM_API_KEY: "dg-key",
      TTS_VOICE: "  aura-2-asteria-en  ",
    };
    const customPrepared = prepareAgentAdapters({ env: customEnv });
    const customBundle = customPrepared.createAdapters({
      sessionId: "s-tts-custom",
      clock,
      scheduler,
      config: customPrepared.sessionConfig,
    });
    const customGen = createGenClipsTtsAdapter({
      apiKey: "dg-key",
      env: customEnv,
    });

    expect(resolveTtsVoice(customEnv)).toBe("aura-2-asteria-en");
    expect((customBundle.ttsAdapter as DeepgramTtsAdapter).model).toBe(
      "aura-2-asteria-en",
    );
    expect(customGen.model).toBe(
      (customBundle.ttsAdapter as DeepgramTtsAdapter).model,
    );
  });

  it("validates TTS_VOICE with Zod (non-empty, starts with aura-2-, ends with -en)", () => {
    expect(TtsVoiceSchema.parse("aura-2-luna-en")).toBe("aura-2-luna-en");
    expect(() => TtsVoiceSchema.parse("")).toThrow();
    expect(() => TtsVoiceSchema.parse("   ")).toThrow();
    expect(() => resolveTtsVoice({ TTS_VOICE: "aura-1-luna-en" })).toThrow();
    expect(() => resolveTtsVoice({ TTS_VOICE: "aura-2-luna-es" })).toThrow();
    expect(() => resolveTtsVoice({ TTS_VOICE: "luna" })).toThrow();
    expect(() => resolveAdapterSelection({ TTS_VOICE: "bad-voice" })).toThrow();
  });

  it("selects GroqWhisperSttAdapter with GROQ_API_KEY and sets sttFinalMs to 2500 (K2, K4)", () => {
    expect(() =>
      prepareAgentAdapters({
        env: { STT_PROVIDER: "groq-whisper" },
      }),
    ).toThrow(/GROQ_API_KEY/);

    const defaultPrepared = prepareAgentAdapters({ env: {} });
    expect(defaultPrepared.sessionConfig.sttFinalMs).toBe(1000);

    const clock = new SystemClock();
    const scheduler = new NodeTimerScheduler();
    const whisperPrepared = prepareAgentAdapters({
      env: { STT_PROVIDER: "groq-whisper", GROQ_API_KEY: "groq-stt-key" },
    });
    expect(whisperPrepared.selection.stt).toBe("groq-whisper");
    expect(whisperPrepared.sessionConfig.sttFinalMs).toBe(2500);

    const bundle = whisperPrepared.createAdapters({
      sessionId: "s-whisper",
      clock,
      scheduler,
      config: whisperPrepared.sessionConfig,
    });
    expect(bundle.sttAdapter.name).toBe("groq-whisper");
    expect(bundle.sttAdapter.capabilities).toEqual({
      streaming: false,
      partials: false,
    });

    const snapshot = buildSessionConfigSnapshot({
      mode: "agent",
      config: whisperPrepared.sessionConfig,
      selection: whisperPrepared.selection,
      adapters: bundle,
    });
    expect(snapshot.providers).toMatchObject({ stt: "groq-whisper" });
    expect(snapshot.timeouts).toMatchObject({ sttFinalMs: 2500 });
  });
});
