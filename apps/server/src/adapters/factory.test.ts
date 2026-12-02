import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SystemClock } from "../runtime/clock.js";
import { NodeTimerScheduler } from "../runtime/timers.js";
import { prepareAgentAdapters, resolveAdapterSelection } from "./factory.js";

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
      "get_current_time",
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
});
