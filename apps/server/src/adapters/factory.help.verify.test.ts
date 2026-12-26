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

// Locked test of the verifier (run 20261225-0434-helpkb, subtask S5). Do not change it.
// "test-key" is a dummy value in an env object. The tests only make the adapters and send no request.

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const MAIN_TOOLS_SHA256 = "9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7";
const MAIN_FAKE_TOOLS_SHA256 = "0b535c94149b6954b2f3933b217df92259cb47f665953f61780855edef402633";
const MAIN_PROMPT_SHA256 = "f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b";
const HELP_PROMPT_SHA256 = "97982fefd31d4dca6ee8ff8567c9c3c652a7213118b4956ffcae641db6ed7470";
const HELP_TOOLS_SHA256 = "f66d66a355535c57010e8780f2e10bba03e8be3e02c0279a994f25277fa5f6cc";

const E1 = { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key", PROMPT_VERSION: "voice-v3.3" } as const;
const REAL_DEFAULT_ENVS: readonly [string, Record<string, string | undefined>][] = [
  ["E1", { ...E1 }],
  ["E1 with HELP_SEARCH ''", { ...E1, HELP_SEARCH: "" }],
  ["E1 with HELP_SEARCH '  '", { ...E1, HELP_SEARCH: "  " }],
  ["E1 with HELP_SEARCH 'off'", { ...E1, HELP_SEARCH: "off" }],
];

function recordingLogger() {
  const calls: { level: string; args: unknown[] }[] = [];
  const record =
    (level: string) =>
    (...args: unknown[]): void => {
      calls.push({ level, args });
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
  const withMessage = (level: string, message: string) =>
    calls.filter((c) => c.level === level && c.args.includes(message));
  return { logger, calls, withMessage };
}

function build(env: Record<string, string | undefined>, logger?: FastifyBaseLogger) {
  const prepared = prepareAgentAdapters({ env, ...(logger !== undefined ? { logger } : {}) });
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const bundle = prepared.createAdapters({
    sessionId: "s-verify-help",
    clock,
    scheduler,
    config: prepared.sessionConfig,
  });
  return { prepared, bundle };
}

const ctx = () => ({ sessionId: "s-verify-help", timezone: "Asia/Kolkata", signal: new AbortController().signal });

/** Runs 1 turn with fake VAD, STT, LLM and TTS, and the tool executor and the system prompt of a bundle. */
async function firstRequestOf(env: Record<string, string | undefined>) {
  const { bundle } = build(env);
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const logger = {
    level: "silent",
    child: () => logger,
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  } as unknown as FastifyBaseLogger;
  const llm = new FakeLlmAdapter({
    scheduler,
    responses: [{ kind: "reply", text: "Sure thing.", latencyMs: 5 }],
  });
  const config = { ...DEFAULT_SESSION_CONFIG, llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!] };
  const sentJson: ServerJsonEvent[] = [];
  expect(bundle.systemPrompt).toBeDefined();
  const runtime = new SessionRuntime({
    sessionId: "sess-verify-default",
    config,
    clock,
    scheduler,
    logger,
    vadAdapter: new FakeVadAdapter({ labels: [{ index: 1, startMs: 100, endMs: 300, text: "hello" }] }),
    sttAdapter: new FakeSttAdapter({ scheduler, turns: [{ text: "Hello there.", latencyMs: 5 }] }),
    llmAdapters: [llm],
    ttsAdapter: new FakeTtsAdapter({ scheduler, turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }] }),
    toolExecutor: bundle.toolExecutor,
    systemPrompt: bundle.systemPrompt ?? "",
    clipSource: new ToneClipSource(config.clips),
    turnStore: new InMemoryTurnStore(),
    turnTimer: new TurnTimer(),
    transport: {
      sendJson: (ev) => sentJson.push(ev),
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
  expect(llm.recordedCalls.length).toBeGreaterThanOrEqual(1);
  expect(sentJson.some((e) => e.type === "error")).toBe(false);
  const request = llm.recordedCalls[0]!;
  const system = request.messages.find((m) => m.role === "system")?.content ?? "";
  const cut = system.indexOf("\n\nCurrent local time:");
  expect(cut).toBeGreaterThan(0);
  return { tools: request.tools, systemBeforeTime: system.slice(0, cut) };
}

describe("verify S5: the default config is byte-identical to main", () => {
  it.each(REAL_DEFAULT_ENVS)("%s: the definitions, the prompt and the versions of main", (_label, env) => {
    const { prepared, bundle } = build(env);
    expect(bundle.toolExecutor.definitions).toBe(TOOLS_V4_DEFINITIONS);
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(MAIN_TOOLS_SHA256);
    expect(prepared.helpSearch).toBe(false);
    expect(prepared.promptVersion).toBe("voice-v3.3");
    expect(prepared.systemPrompt).toHaveLength(1517);
    expect(sha256(prepared.systemPrompt)).toBe(MAIN_PROMPT_SHA256);
    expect(bundle.systemPrompt).toBe(prepared.systemPrompt);
    expect(bundle.promptVersion).toBe(prepared.promptVersion);
  });

  it("the fake LLM with no env: the fake definitions, the prompt and the versions of main", () => {
    const { prepared, bundle } = build({});
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(MAIN_FAKE_TOOLS_SHA256);
    expect(prepared.helpSearch).toBe(false);
    expect(prepared.promptVersion).toBe("voice-v3.3");
    expect(sha256(prepared.systemPrompt)).toBe(MAIN_PROMPT_SHA256);
    expect(bundle.systemPrompt).toBe(prepared.systemPrompt);
    expect(bundle.promptVersion).toBe("voice-v3.3");
  });

  it.each(REAL_DEFAULT_ENVS)("%s: the first LLM request of a call has the tools and the prompt of main", async (_label, env) => {
    const { tools, systemBeforeTime } = await firstRequestOf(env);
    expect(sha256(JSON.stringify(tools))).toBe(MAIN_TOOLS_SHA256);
    expect(sha256(systemBeforeTime)).toBe(MAIN_PROMPT_SHA256);
  });

  it("the session record has the versions of main", () => {
    const { prepared, bundle } = build({ ...E1 });
    const snap = buildSessionConfigSnapshot({
      mode: "agent",
      config: prepared.sessionConfig,
      selection: prepared.selection,
      adapters: bundle,
    });
    expect(snap.prompt_version).toBe("voice-v3.3");
    expect(snap.tool_schema_version).toBe("tools-v4");
    const fake = build({});
    const fakeSnap = buildSessionConfigSnapshot({ mode: "agent", config: fake.prepared.sessionConfig, adapters: fake.bundle });
    expect(fakeSnap.prompt_version).toBe("voice-v3.3");
    expect(fakeSnap.tool_schema_version).toBe("tools-v4");
    const none = buildSessionConfigSnapshot({ mode: "agent", config: DEFAULT_SESSION_CONFIG });
    expect(none.prompt_version).toBe("voice-v3.3");
    expect(none.tool_schema_version).toBe("tools-v4");
  });
});

describe("verify S5: HELP_SEARCH=on", () => {
  const ON = { ...E1, HELP_SEARCH: "on" };

  it("with a real LLM: search_help, the help paragraph and the help versions", () => {
    const { prepared, bundle } = build(ON);
    expect(prepared.helpSearch).toBe(true);
    expect(prepared.promptVersion).toBe("voice-v3.3+help-v1");
    expect(prepared.systemPrompt).toHaveLength(1840);
    expect(sha256(prepared.systemPrompt)).toBe(HELP_PROMPT_SHA256);
    expect(bundle.toolExecutor.definitions).toBe(TOOLS_V4_HELP_DEFINITIONS);
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(HELP_TOOLS_SHA256);
    expect(bundle.systemPrompt).toBe(prepared.systemPrompt);
    expect(bundle.promptVersion).toBe("voice-v3.3+help-v1");
    const second = prepared.createAdapters({
      sessionId: "s-verify-help-2",
      clock: new VirtualClock(1000),
      scheduler: new VirtualTimerScheduler(new VirtualClock(1000)),
      config: prepared.sessionConfig,
    });
    expect(second.toolExecutor).not.toBe(bundle.toolExecutor);
    expect(second.toolExecutor.definitions).toBe(TOOLS_V4_HELP_DEFINITIONS);
  });

  it("the first LLM request of a call has search_help and the help prompt", async () => {
    const { tools, systemBeforeTime } = await firstRequestOf(ON);
    expect(sha256(JSON.stringify(tools))).toBe(HELP_TOOLS_SHA256);
    expect(sha256(systemBeforeTime)).toBe(HELP_PROMPT_SHA256);
  });

  it("the tool executor finds an article of the committed corpus, and gives not_found for no match", async () => {
    const { bundle } = build(ON);
    let firstByTitle = 0;
    for (const article of loadHelpCorpus().articles) {
      const result = (await bundle.toolExecutor.execute(
        "search_help",
        JSON.stringify({ query: article.title }),
        ctx(),
      )) as { found: boolean; articles?: { ref: string }[] };
      if (result.found && result.articles?.[0]?.ref === article.id) {
        firstByTitle += 1;
      }
    }
    expect(firstByTitle).toBeGreaterThanOrEqual(1);
    const none = (await bundle.toolExecutor.execute("search_help", '{"query":"zzqx vvkw"}', ctx())) as Record<
      string,
      unknown
    >;
    expect(none.found).toBe(false);
    expect(none.status).toBe("not_found");
  });

  it("the session record has the help versions", () => {
    const { prepared, bundle } = build(ON);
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
    build(ON, rec.logger);
    const infos = rec.withMessage("info", "help_search_on");
    expect(infos).toHaveLength(1);
    const fields = infos[0]!.args.find((a) => a !== null && typeof a === "object") as Record<string, unknown>;
    expect(fields.articles).toBe(loadHelpCorpus().articles.length);
    expect(fields.retriever).toBe("bm25-lexical");
    expect(fields.prompt_version).toBe("voice-v3.3+help-v1");
    expect(fields.tool_schema_version).toBe("tools-v4+help-v1");

    const off = recordingLogger();
    build({ ...E1 }, off.logger);
    expect(off.withMessage("info", "help_search_on")).toHaveLength(0);
    expect(off.withMessage("warn", "help_search_needs_real_llm")).toHaveLength(0);
  });

  it("with the fake LLM: the default stays, and the logger gets 1 warn help_search_needs_real_llm", () => {
    const rec = recordingLogger();
    const { prepared, bundle } = build({ HELP_SEARCH: "on" }, rec.logger);
    expect(prepared.helpSearch).toBe(false);
    expect(prepared.promptVersion).toBe("voice-v3.3");
    expect(sha256(prepared.systemPrompt)).toBe(MAIN_PROMPT_SHA256);
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(MAIN_FAKE_TOOLS_SHA256);
    expect(rec.withMessage("warn", "help_search_needs_real_llm")).toHaveLength(1);
    expect(rec.withMessage("info", "help_search_on")).toHaveLength(0);
  });

  it("throws an Error that contains HELP_SEARCH for a wrong value", () => {
    expect(() => prepareAgentAdapters({ env: { HELP_SEARCH: "yes" } })).toThrow(/HELP_SEARCH/);
    expect(() => prepareAgentAdapters({ env: { ...E1, HELP_SEARCH: "yes" } })).toThrow(/HELP_SEARCH/);
  });
});
