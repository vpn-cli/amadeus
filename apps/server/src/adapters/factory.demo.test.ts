// Locked test of run 20261226-0636-keyless, subtask S4: the selection VOICE_ADAPTERS=demo of the adapter factory.
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { SEEDED_ORDERS } from "../tools/order-status.js";
import { AppToolExecutor } from "../tools/registry.js";
import {
  createSummaryLlmAdapter,
  DEMO_ADAPTER_SELECTION,
  demoIgnoredProviderVars,
  prepareAgentAdapters,
  resolveAdapterSelection,
  type PreparedAgentAdapters,
} from "./factory.js";
import { ToneClipSource } from "./fakes/clip-source.js";
import { loadDemoScript } from "./fakes/demo-script.js";
import { demoTtsAudioBytes } from "./fakes/demo-tts.js";
import type { SttEvent, TtsAudioChunk } from "./types.js";

const DEMO_SELECTION = { mode: "demo", vad: "silero", stt: "demo", llm: "demo", tts: "demo" };

interface LogEntry {
  readonly level: "info" | "warn" | "error";
  readonly obj: unknown;
  readonly msg: string | undefined;
}

function createTestLogger(): { readonly logger: FastifyBaseLogger; readonly entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const record = (level: LogEntry["level"]) => (obj: unknown, msg?: string) => {
    entries.push({ level, obj, msg });
  };
  const logger = {
    level: "info",
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    debug: () => {},
    trace: () => {},
    fatal: record("error"),
    child: () => logger,
  } as unknown as FastifyBaseLogger;
  return { logger, entries };
}

function makeContext(prepared: PreparedAgentAdapters, msPerChar?: number) {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  return {
    scheduler,
    ctx: {
      sessionId: "s-demo",
      clock,
      scheduler,
      config:
        msPerChar === undefined
          ? prepared.sessionConfig
          : { ...prepared.sessionConfig, msPerChar },
    },
  };
}

async function firstFinalText(prepared: PreparedAgentAdapters): Promise<string> {
  const { scheduler, ctx } = makeContext(prepared);
  const bundle = prepared.createAdapters(ctx);
  const session = await bundle.sttAdapter.open({ sampleRate: 16000, channels: 1, encoding: "linear16" });
  session.startTurn(1);
  await session.finalize(1);
  scheduler.advanceBy(1_000);
  await session.close();
  const events: SttEvent[] = [];
  for await (const event of session.events) {
    events.push(event);
  }
  const final = events.find((e) => e.type === "final");
  if (final === undefined || final.type !== "final") {
    throw new Error("no final event");
  }
  return final.text;
}

describe("adapter factory: VOICE_ADAPTERS=demo (keyless demo)", () => {
  it("resolves the demo selection, and the default stays fake", () => {
    expect(DEMO_ADAPTER_SELECTION).toEqual(DEMO_SELECTION);
    expect(resolveAdapterSelection({ VOICE_ADAPTERS: "demo" })).toEqual(DEMO_ADAPTER_SELECTION);
    expect(resolveAdapterSelection({ VOICE_ADAPTERS: " demo " })).toEqual(DEMO_ADAPTER_SELECTION);
    expect(resolveAdapterSelection({})).toEqual({
      mode: "fake",
      vad: "fake",
      stt: "fake",
      llm: "fake",
      tts: "fake",
    });
    expect(resolveAdapterSelection({ VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero" })).toEqual({
      mode: "fake",
      vad: "silero",
      stt: "fake",
      llm: "fake",
      tts: "fake",
    });
  });

  it("lets the demo win over VAD_PROVIDER, STT_PROVIDER, LLM_PROVIDER and TTS_PROVIDER, with one warn log of the names", async () => {
    const env = {
      VOICE_ADAPTERS: "demo",
      VAD_PROVIDER: "fake",
      STT_PROVIDER: "deepgram",
      LLM_PROVIDER: "groq",
      TTS_PROVIDER: "deepgram",
    };
    expect(resolveAdapterSelection(env)).toEqual(DEMO_ADAPTER_SELECTION);
    expect(demoIgnoredProviderVars(env)).toEqual([
      "VAD_PROVIDER",
      "STT_PROVIDER",
      "LLM_PROVIDER",
      "TTS_PROVIDER",
    ]);
    const { logger, entries } = createTestLogger();
    let prepared: PreparedAgentAdapters | undefined;
    expect(() => {
      prepared = prepareAgentAdapters({ env, logger });
    }).not.toThrow();
    expect(prepared!.selection).toEqual(DEMO_ADAPTER_SELECTION);

    const warns = entries.filter((e) => e.level === "warn" && e.msg === "demo_ignores_provider_vars");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.obj).toEqual({
      ignored: ["VAD_PROVIDER", "STT_PROVIDER", "LLM_PROVIDER", "TTS_PROVIDER"],
    });
    const on = entries.filter((e) => e.level === "info" && e.msg === "keyless_demo_on");
    expect(on).toHaveLength(1);
    expect(on[0]!.obj).toEqual({ lines: 5 });
    // A log holds names only, never a value.
    const logText = JSON.stringify(entries);
    expect(logText).not.toContain("deepgram");
    expect(logText).not.toContain("groq");

    const { ctx } = makeContext(prepared!);
    const bundle = prepared!.createAdapters(ctx);
    expect(bundle.vadAdapter.name).toBe("silero-vad");
    expect(bundle.sttAdapter.name).toBe("demo-stt");
    expect(bundle.llmAdapters.map((a) => a.name)).toEqual(["demo-llm"]);
    expect(bundle.ttsAdapter.name).toBe("demo-tts");
    await prepared!.close();
  });

  it("gives no ignored name and no warn log for the demo with VAD_PROVIDER=silero", () => {
    const env = { VOICE_ADAPTERS: "demo", VAD_PROVIDER: "silero" };
    expect(demoIgnoredProviderVars(env)).toEqual([]);
    expect(demoIgnoredProviderVars({ VOICE_ADAPTERS: "demo" })).toEqual([]);
    expect(demoIgnoredProviderVars({ VOICE_ADAPTERS: "demo", STT_PROVIDER: "  ", VAD_PROVIDER: " silero " })).toEqual([]);
    expect(demoIgnoredProviderVars({ TTS_PROVIDER: "fake", STT_PROVIDER: "fake" })).toEqual([
      "STT_PROVIDER",
      "TTS_PROVIDER",
    ]);
    const { logger, entries } = createTestLogger();
    const prepared = prepareAgentAdapters({ env, logger });
    expect(prepared.selection).toEqual(DEMO_ADAPTER_SELECTION);
    expect(entries.filter((e) => e.level === "warn")).toEqual([]);
    expect(entries.filter((e) => e.msg === "keyless_demo_on")).toHaveLength(1);
  });

  it("throws for a bad STT_PROVIDER value with the demo, as with fake", () => {
    expect(() => resolveAdapterSelection({ VOICE_ADAPTERS: "demo", STT_PROVIDER: "bogus" })).toThrow();
    expect(() => resolveAdapterSelection({ VOICE_ADAPTERS: "fake", STT_PROVIDER: "bogus" })).toThrow();
    expect(() => resolveAdapterSelection({ VOICE_ADAPTERS: "bogus" })).toThrow();
  });

  it("builds the demo bundle with no API key: Silero VAD, demo STT, LLM and TTS, and the real tool executor", async () => {
    const prepared = prepareAgentAdapters({ env: { VOICE_ADAPTERS: "demo" } });
    expect(prepared.helpSearch).toBe(false);
    expect(prepared.actionTool).toBe(false);
    expect(prepared.vadWorkers).toBe(0);
    const { ctx } = makeContext(prepared);
    const bundle = prepared.createAdapters(ctx);
    expect(bundle.vadAdapter.name).toBe("silero-vad");
    expect(bundle.sttAdapter.name).toBe("demo-stt");
    expect(bundle.llmAdapters).toHaveLength(1);
    expect(bundle.llmAdapters[0]!.name).toBe("demo-llm");
    expect(bundle.llmAdapters[0]!.model).toBe("demo-rule-v1");
    expect(bundle.ttsAdapter.name).toBe("demo-tts");
    expect(bundle.toolExecutor).toBeInstanceOf(AppToolExecutor);
    expect(bundle.clipSource).toBeInstanceOf(ToneClipSource);
    expect(bundle.agentErrorClip).toBeUndefined();
    const result = await bundle.toolExecutor.execute("get_order_status", '{"order_id":"1089"}', {
      sessionId: "s-demo",
      timezone: "UTC",
      signal: new AbortController().signal,
    });
    expect(result).toEqual(SEEDED_ORDERS["1089"]);
    await prepared.close();
  });

  it("keeps helpSearch and actionTool false in the demo when HELP_SEARCH and ACTION_TOOL are on", () => {
    const { logger, entries } = createTestLogger();
    const prepared = prepareAgentAdapters({
      env: { VOICE_ADAPTERS: "demo", HELP_SEARCH: "on", ACTION_TOOL: "on" },
      logger,
    });
    expect(prepared.helpSearch).toBe(false);
    expect(prepared.actionTool).toBe(false);
    const warnMessages = entries.filter((e) => e.level === "warn").map((e) => e.msg);
    expect(warnMessages).toContain("help_search_needs_real_llm");
    expect(warnMessages).toContain("action_tool_needs_real_llm");
    const { ctx } = makeContext(prepared);
    const bundle = prepared.createAdapters(ctx);
    expect(bundle.toolExecutor).toBeInstanceOf(AppToolExecutor);
    expect(bundle.toolExecutor.definitions.map((d) => d.name)).toEqual(["get_order_status"]);
  });

  it("gives each bundle its own script position: each call starts at line 1", async () => {
    const prepared = prepareAgentAdapters({ env: { VOICE_ADAPTERS: "demo" } });
    const line1 = loadDemoScript().lines[0]!;
    expect(await firstFinalText(prepared)).toBe(line1);
    expect(await firstFinalText(prepared)).toBe(line1);
  });

  it("gives the demo TTS the msPerChar of the session config", async () => {
    const prepared = prepareAgentAdapters({ env: { VOICE_ADAPTERS: "demo" } });
    const { scheduler, ctx } = makeContext(prepared, 10);
    const bundle = prepared.createAdapters(ctx);
    const session = await bundle.ttsAdapter.open({ sampleRate: 24000, channels: 1, encoding: "linear16" });
    const turn = session.startTurn(1, new AbortController().signal);
    turn.push("Hello.");
    turn.push("I can check the status of an order.");
    turn.end();
    scheduler.advanceBy(1_000);
    const chunks: TtsAudioChunk[] = [];
    for await (const chunk of turn.audio) {
      chunks.push(chunk);
    }
    const bytes = chunks.reduce((sum, c) => sum + (c.type === "audio" ? (c.pcm24k?.byteLength ?? 0) : 0), 0);
    expect(bytes).toBe(demoTtsAudioBytes(41, 10));
    await session.close();
  });

  it("throws the error of loadDemoScript for an absent demo script file", () => {
    expect(() =>
      prepareAgentAdapters({
        env: { VOICE_ADAPTERS: "demo" },
        demoScriptPath: "Z:/absent/folder/demo-script.json",
      }),
    ).toThrowError(/^Invalid demo script/);
  });

  it("gives the fake summary adapter for the demo, with no GROQ_API_KEY", () => {
    const scheduler = new VirtualTimerScheduler(new VirtualClock());
    let adapter: ReturnType<typeof createSummaryLlmAdapter> | undefined;
    expect(() => {
      adapter = createSummaryLlmAdapter({
        model: "openai/gpt-oss-20b",
        scheduler,
        env: { VOICE_ADAPTERS: "demo" },
      });
    }).not.toThrow();
    expect(adapter!.name).toBe("fake-llm");
  });

  it("keeps the fake adapters for VOICE_ADAPTERS=fake, as before the demo", () => {
    const prepared = prepareAgentAdapters({ env: { VOICE_ADAPTERS: "fake" } });
    const { ctx } = makeContext(prepared);
    const bundle = prepared.createAdapters(ctx);
    expect(bundle.vadAdapter.name).toBe("fake-vad");
    expect(bundle.sttAdapter.name).toBe("fake-stt");
    expect(bundle.llmAdapters.map((a) => a.name)).toEqual(["fake-llm"]);
    expect(bundle.ttsAdapter.name).toBe("fake-tts");
  });
});
