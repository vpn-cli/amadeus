import { createHash } from "node:crypto";
import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { buildSessionConfigSnapshot } from "../db/turn-store.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { VirtualClock } from "../runtime/clock.js";
import { SessionRuntime } from "../runtime/session-runtime.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore } from "../runtime/turn-store.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { loadHelpCorpus } from "../tools/help/corpus.js";
import { TOOLS_V4_DEFINITIONS, TOOLS_V4_HELP_DEFINITIONS } from "../tools/registry.js";
import { ToneClipSource } from "./fakes/clip-source.js";
import { FakeLlmAdapter } from "./fakes/fake-llm.js";
import { FakeSttAdapter } from "./fakes/fake-stt.js";
import { FakeTtsAdapter } from "./fakes/fake-tts.js";
import { FakeVadAdapter } from "./fakes/fake-vad.js";
import { prepareAgentAdapters } from "./factory.js";

// "test-key" is a dummy value in an env object. These tests only make the adapters.
// No test gives a Groq adapter to a session, so no test sends a request to a provider.

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

// SHA-256 values of the base commit 00ee042 (plan-help-texts.json of run 20261225-0434-helpkb).
const MAIN_TOOLS_SHA256 = "9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7";
const MAIN_FAKE_TOOLS_SHA256 = "0b535c94149b6954b2f3933b217df92259cb47f665953f61780855edef402633";
const MAIN_PROMPT_SHA256 = "f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b";
const HELP_PROMPT_SHA256 = "97982fefd31d4dca6ee8ff8567c9c3c652a7213118b4956ffcae641db6ed7470";
const HELP_TOOLS_SHA256 = "f66d66a355535c57010e8780f2e10bba03e8be3e02c0279a994f25277fa5f6cc";

const E1 = { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key", PROMPT_VERSION: "voice-v3.3" } as const;
const E1_DEFAULT_ENVS: readonly Record<string, string | undefined>[] = [
  { ...E1 },
  { ...E1, HELP_SEARCH: "" },
  { ...E1, HELP_SEARCH: "off" },
];
const DEFAULT_ENVS: readonly Record<string, string | undefined>[] = [...E1_DEFAULT_ENVS, {}];
const HELP_ON = { ...E1, HELP_SEARCH: "on" };

interface LogCall {
  readonly level: string;
  readonly fields: unknown;
  readonly message: unknown;
}

function recordingLogger() {
  const calls: LogCall[] = [];
  const record =
    (level: string) =>
    (fields: unknown, message?: unknown): void => {
      calls.push({ level, fields, message });
    };
  const logger = {
    level: "info",
    child: () => logger,
    trace: record("trace"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    fatal: record("fatal"),
    silent: () => {},
  } as unknown as FastifyBaseLogger;
  return { logger, calls };
}

const silentLogger = {
  level: "silent",
  child: () => silentLogger,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
} as unknown as FastifyBaseLogger;

function build(env: Record<string, string | undefined>, logger?: FastifyBaseLogger) {
  const prepared = prepareAgentAdapters({ env, ...(logger !== undefined ? { logger } : {}) });
  const clock = new VirtualClock(1000);
  const bundle = prepared.createAdapters({
    sessionId: "s-help",
    clock,
    scheduler: new VirtualTimerScheduler(clock),
    config: prepared.sessionConfig,
  });
  return { prepared, bundle };
}

const toolCtx = () => ({ sessionId: "s-help", timezone: "UTC", signal: new AbortController().signal });

/**
 * Runs 1 turn of a SessionRuntime with fake VAD, STT, LLM and TTS. Only the tool
 * executor and the system prompt come from the factory bundle.
 */
async function firstLlmRequestOf(env: Record<string, string | undefined>) {
  const { bundle } = build(env);
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const llm = new FakeLlmAdapter({
    scheduler,
    responses: [{ kind: "reply", text: "Sure thing.", latencyMs: 5 }],
  });
  const config = { ...DEFAULT_SESSION_CONFIG, llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!] };
  const sent: ServerJsonEvent[] = [];
  expect(bundle.systemPrompt).toBeDefined();
  const runtime = new SessionRuntime({
    sessionId: "sess-help-default",
    config,
    clock,
    scheduler,
    logger: silentLogger,
    vadAdapter: new FakeVadAdapter({ labels: [{ index: 1, startMs: 100, endMs: 300, text: "hello" }] }),
    sttAdapter: new FakeSttAdapter({ scheduler, turns: [{ text: "Hello there.", latencyMs: 5 }] }),
    llmAdapters: [llm],
    ttsAdapter: new FakeTtsAdapter({ scheduler, turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }] }),
    toolExecutor: bundle.toolExecutor,
    systemPrompt: bundle.systemPrompt!,
    clipSource: new ToneClipSource(config.clips),
    turnStore: new InMemoryTurnStore(),
    turnTimer: new TurnTimer(),
    transport: {
      sendJson: (ev) => sent.push(ev),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    },
  });
  runtime.startSession("UTC", 1);
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
  const frame = new Uint8Array(640);
  for (let seq = 0; seq <= 46; seq += 1) {
    clock.advance(20);
    runtime.handleMicFrame(frame);
  }
  for (let step = 0; step < 20; step += 1) {
    scheduler.advanceBy(10);
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  }
  runtime.close();
  expect(sent.some((e) => e.type === "error")).toBe(false);
  expect(llm.recordedCalls.length).toBeGreaterThanOrEqual(1);
  const request = llm.recordedCalls[0]!;
  const system = request.messages.find((m) => m.role === "system")?.content ?? "";
  const cut = system.indexOf("\n\nCurrent local time:");
  expect(cut).toBeGreaterThan(0);
  return { tools: request.tools, systemBeforeTime: system.slice(0, cut) };
}

describe("prepareAgentAdapters with the default help search config", () => {
  it("keeps the tool definitions of the default config byte-identical to main", () => {
    for (const env of E1_DEFAULT_ENVS) {
      const { bundle } = build(env);
      expect(bundle.toolExecutor.definitions).toBe(TOOLS_V4_DEFINITIONS);
      expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(MAIN_TOOLS_SHA256);
    }
    const fake = build({});
    expect(sha256(JSON.stringify(fake.bundle.toolExecutor.definitions))).toBe(MAIN_FAKE_TOOLS_SHA256);
  });

  it("keeps the system prompt of the default config byte-identical to main", () => {
    for (const env of DEFAULT_ENVS) {
      const { prepared, bundle } = build(env);
      expect(prepared.helpSearch).toBe(false);
      expect(prepared.promptVersion).toBe("voice-v3.3");
      expect(prepared.systemPrompt).toHaveLength(1517);
      expect(sha256(prepared.systemPrompt)).toBe(MAIN_PROMPT_SHA256);
      expect(bundle.systemPrompt).toBe(prepared.systemPrompt);
      expect(bundle.promptVersion).toBe(prepared.promptVersion);
    }
  });

  it("keeps the first LLM request of a default call byte-identical to main", async () => {
    for (const env of E1_DEFAULT_ENVS) {
      const { tools, systemBeforeTime } = await firstLlmRequestOf(env);
      expect(sha256(JSON.stringify(tools))).toBe(MAIN_TOOLS_SHA256);
      expect(sha256(systemBeforeTime)).toBe(MAIN_PROMPT_SHA256);
    }
  });

  it("gives the versions of main to the session record", () => {
    const { prepared, bundle } = build({ ...E1 });
    const snap = buildSessionConfigSnapshot({
      mode: "agent",
      config: prepared.sessionConfig,
      selection: prepared.selection,
      adapters: bundle,
    });
    expect(snap.prompt_version).toBe("voice-v3.3");
    expect(snap.tool_schema_version).toBe("tools-v4");
    const none = buildSessionConfigSnapshot({ mode: "agent", config: DEFAULT_SESSION_CONFIG });
    expect(none.prompt_version).toBe("voice-v3.3");
    expect(none.tool_schema_version).toBe("tools-v4");
  });

  it("logs no help search line with the default config", () => {
    const rec = recordingLogger();
    build({ ...E1 }, rec.logger);
    expect(rec.calls.filter((c) => c.message === "help_search_on")).toHaveLength(0);
    expect(rec.calls.filter((c) => c.message === "help_search_needs_real_llm")).toHaveLength(0);
  });
});

describe("prepareAgentAdapters with HELP_SEARCH=on", () => {
  it("adds search_help and the help paragraph when HELP_SEARCH is on with a real LLM", () => {
    const { prepared, bundle } = build(HELP_ON);
    expect(prepared.helpSearch).toBe(true);
    expect(prepared.promptVersion).toBe("voice-v3.3+help-v1");
    expect(sha256(prepared.systemPrompt)).toBe(HELP_PROMPT_SHA256);
    expect(bundle.toolExecutor.definitions).toBe(TOOLS_V4_HELP_DEFINITIONS);
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(HELP_TOOLS_SHA256);
    expect(bundle.systemPrompt).toBe(prepared.systemPrompt);
    expect(bundle.promptVersion).toBe(prepared.promptVersion);
  });

  it("gives each call its own tool executor with the help definitions", () => {
    const { prepared, bundle } = build(HELP_ON);
    const clock = new VirtualClock(1000);
    const second = prepared.createAdapters({
      sessionId: "s-help-2",
      clock,
      scheduler: new VirtualTimerScheduler(clock),
      config: prepared.sessionConfig,
    });
    expect(second.toolExecutor).not.toBe(bundle.toolExecutor);
    expect(second.toolExecutor.definitions).toBe(TOOLS_V4_HELP_DEFINITIONS);
  });

  it("gives search_help and the help prompt to the first LLM request of a call", async () => {
    const { tools, systemBeforeTime } = await firstLlmRequestOf(HELP_ON);
    expect(sha256(JSON.stringify(tools))).toBe(HELP_TOOLS_SHA256);
    expect(sha256(systemBeforeTime)).toBe(HELP_PROMPT_SHA256);
  });

  it("finds an article of the committed corpus by its title, and gives not_found for no match", async () => {
    const { bundle } = build(HELP_ON);
    let foundByTitle = 0;
    for (const article of loadHelpCorpus().articles) {
      const result = (await bundle.toolExecutor.execute(
        "search_help",
        JSON.stringify({ query: article.title }),
        toolCtx(),
      )) as { found: boolean; articles?: { ref: string }[] };
      if (result.found && result.articles?.[0]?.ref === article.id) {
        foundByTitle += 1;
      }
    }
    expect(foundByTitle).toBeGreaterThanOrEqual(1);
    const none = (await bundle.toolExecutor.execute("search_help", '{"query":"zzqx vvkw"}', toolCtx())) as Record<
      string,
      unknown
    >;
    expect(none.found).toBe(false);
    expect(none.status).toBe("not_found");
  });

  it("gives the help versions to the session record", () => {
    const { prepared, bundle } = build(HELP_ON);
    const snap = buildSessionConfigSnapshot({
      mode: "agent",
      config: prepared.sessionConfig,
      selection: prepared.selection,
      adapters: bundle,
    });
    expect(snap.prompt_version).toBe("voice-v3.3+help-v1");
    expect(snap.tool_schema_version).toBe("tools-v4+help-v1");
  });

  it("logs help_search_on 1 time with the article count and the retriever name", () => {
    const rec = recordingLogger();
    build(HELP_ON, rec.logger);
    const infos = rec.calls.filter((c) => c.level === "info" && c.message === "help_search_on");
    expect(infos).toHaveLength(1);
    expect(infos[0]!.fields).toEqual({
      articles: loadHelpCorpus().articles.length,
      retriever: "bm25-lexical",
      prompt_version: "voice-v3.3+help-v1",
      tool_schema_version: "tools-v4+help-v1",
    });
  });

  it("keeps the default with the fake LLM and logs 1 warn help_search_needs_real_llm", () => {
    const rec = recordingLogger();
    const { prepared, bundle } = build({ HELP_SEARCH: "on" }, rec.logger);
    expect(prepared.helpSearch).toBe(false);
    expect(prepared.promptVersion).toBe("voice-v3.3");
    expect(sha256(prepared.systemPrompt)).toBe(MAIN_PROMPT_SHA256);
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(MAIN_FAKE_TOOLS_SHA256);
    const warns = rec.calls.filter((c) => c.level === "warn" && c.message === "help_search_needs_real_llm");
    expect(warns).toHaveLength(1);
    expect(rec.calls.filter((c) => c.message === "help_search_on")).toHaveLength(0);
  });

  it("makes the adapters with no logger when HELP_SEARCH is on", () => {
    expect(build(HELP_ON).prepared.helpSearch).toBe(true);
    expect(build({ HELP_SEARCH: "on" }).prepared.helpSearch).toBe(false);
  });

  it("throws an Error that contains HELP_SEARCH for a wrong value", () => {
    expect(() => prepareAgentAdapters({ env: { HELP_SEARCH: "yes" } })).toThrow(/HELP_SEARCH/);
    expect(() => prepareAgentAdapters({ env: { ...E1, HELP_SEARCH: "yes" } })).toThrow(/HELP_SEARCH/);
  });
});
