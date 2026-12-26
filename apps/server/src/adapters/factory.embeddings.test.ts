// Locked test of subtask S4 (run 20261226-1457-embsrv). The verifier wrote it before the code.
// HELP_RETRIEVER in the factory. A fake EmbeddingsAdapter replaces the model, or the option helpEmbeddingsDir
// points at an empty temp folder. No model file, no network, and no import of the runtime package here.
// "test-key" is a dummy value in an env object. No test gives a Groq adapter to a session.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { loadHelpCorpus } from "../tools/help/corpus.js";
import { helpPassageText } from "../tools/help/embedding-retriever.js";
import { TOOLS_V4_HELP_DEFINITIONS } from "../tools/registry.js";
import { MissingEmbeddingsModelError } from "./embeddings/minilm-onnx.js";
import { prepareAgentAdapters } from "./factory.js";
import type { EmbeddingsAdapter } from "./types.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

// The SHA-256 values of factory.help.test.ts.
const MAIN_TOOLS_SHA256 = "9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7";
const MAIN_FAKE_TOOLS_SHA256 = "0b535c94149b6954b2f3933b217df92259cb47f665953f61780855edef402633";
const MAIN_PROMPT_SHA256 = "f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b";
const HELP_PROMPT_SHA256 = "97982fefd31d4dca6ee8ff8567c9c3c652a7213118b4956ffcae641db6ed7470";
const HELP_TOOLS_SHA256 = "f66d66a355535c57010e8780f2e10bba03e8be3e02c0279a994f25277fa5f6cc";
const DOWNLOAD_COMMAND = "pnpm -C apps/server model:embeddings";

const GROQ = { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key", PROMPT_VERSION: "voice-v3.3" } as const;
const MINILM_ON = { ...GROQ, HELP_SEARCH: "on", HELP_RETRIEVER: "minilm" } as const;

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

const articles = loadHelpCorpus().articles;
const TARGET = 5;
const DIM = articles.length + 1;

interface EmbedCall {
  readonly text: string;
  readonly kind: "query" | "passage";
  readonly signal: AbortSignal;
}

/**
 * A fake adapter: article i gets axis i. The query "target" gets the axis of article TARGET (score 1).
 * The query "hang" waits until its signal aborts. Each other query gets the last axis (score 0 for all).
 */
function fakeEmbeddings(): { readonly adapter: EmbeddingsAdapter; readonly calls: EmbedCall[] } {
  const calls: EmbedCall[] = [];
  const axis = (i: number): Float32Array => {
    const v = new Float32Array(DIM);
    v[i] = 1;
    return v;
  };
  const adapter: EmbeddingsAdapter = {
    name: "minilm-l6-v2-int8",
    dimension: DIM,
    embed(text, kind, signal): Promise<Float32Array> {
      calls.push({ text, kind, signal });
      if (kind === "passage") {
        const index = articles.findIndex((a) => helpPassageText(a) === text);
        return Promise.resolve(axis(index >= 0 ? index : DIM - 1));
      }
      if (text === "hang") {
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("embed aborted")), { once: true });
        });
      }
      return Promise.resolve(axis(text === "target" ? TARGET : DIM - 1));
    },
  };
  return { adapter, calls };
}

function prepareWithFake(env: Record<string, string | undefined>) {
  const rec = recordingLogger();
  const fake = fakeEmbeddings();
  let loads = 0;
  const prepared = prepareAgentAdapters({
    env,
    logger: rec.logger,
    loadEmbeddingsAdapter: async () => {
      loads += 1;
      return fake.adapter;
    },
  });
  return { prepared, rec, fake, loads: () => loads };
}

function bundleOf(prepared: ReturnType<typeof prepareAgentAdapters>) {
  const clock = new VirtualClock(1000);
  return prepared.createAdapters({
    sessionId: "s-embeddings",
    clock,
    scheduler: new VirtualTimerScheduler(clock),
    config: prepared.sessionConfig,
  });
}

const ctxOf = (signal: AbortSignal) => ({ sessionId: "s-embeddings", timezone: "UTC", signal });
const live = (): AbortSignal => new AbortController().signal;

describe("prepareAgentAdapters with HELP_RETRIEVER=minilm and the help search on", () => {
  it("(a-d) keeps the help tools and the help prompt, and logs help_search_on with the minilm retriever", () => {
    const { prepared, rec } = prepareWithFake({ ...MINILM_ON });
    expect(prepared.helpSearch).toBe(true);
    expect(prepared.helpRetrieverName).toBe("minilm");
    const bundle = bundleOf(prepared);
    expect(bundle.toolExecutor.definitions).toEqual(TOOLS_V4_HELP_DEFINITIONS);
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(HELP_TOOLS_SHA256);
    expect(sha256(prepared.systemPrompt)).toBe(HELP_PROMPT_SHA256);
    expect(prepared.promptVersion).toBe("voice-v3.3+help-v1");
    const infos = rec.calls.filter((c) => c.level === "info" && c.message === "help_search_on");
    expect(infos).toHaveLength(1);
    expect(infos[0]!.fields).toEqual({
      articles: 21,
      retriever: "minilm-l6-v2-int8",
      prompt_version: "voice-v3.3+help-v1",
      tool_schema_version: "tools-v4+help-v1",
    });
  });

  it("(e) preloadModels makes the article vectors 1 time and gives minilm-l6-v2-int8", async () => {
    const { prepared, fake, loads } = prepareWithFake({ ...MINILM_ON });
    expect(loads()).toBe(0);
    expect(await prepared.preloadModels()).toEqual(["minilm-l6-v2-int8"]);
    expect(loads()).toBe(1);
    const passages = fake.calls.filter((c) => c.kind === "passage");
    expect(passages).toHaveLength(21);
    expect(passages.map((c) => c.text)).toEqual(articles.map((a) => helpPassageText(a)));
    await prepared.preloadModels();
    expect(loads()).toBe(1);
    expect(fake.calls.filter((c) => c.kind === "passage")).toHaveLength(21);
  });

  it("(f, g) search_help uses the embeddings retriever with the signal of the tool call", async () => {
    const { prepared, fake } = prepareWithFake({ ...MINILM_ON });
    await prepared.preloadModels();
    const bundle = bundleOf(prepared);
    const signal = live();
    const found = (await bundle.toolExecutor.execute("search_help", '{"query":"target"}', ctxOf(signal))) as {
      found: boolean;
      articles?: { ref: string }[];
    };
    expect(found.found).toBe(true);
    expect(found.articles?.[0]?.ref).toBe(articles[TARGET]!.id);
    const queryCalls = fake.calls.filter((c) => c.kind === "query");
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]?.text).toBe("target");
    expect(queryCalls[0]?.signal).toBe(signal);

    const none = (await bundle.toolExecutor.execute("search_help", '{"query":"no article is about this"}', ctxOf(live()))) as Record<
      string,
      unknown
    >;
    expect(none.found).toBe(false);
    expect(none.status).toBe("not_found");
  });

  it("(h) search_help rejects with a message that names preloadModels before preloadModels()", async () => {
    const { prepared, loads } = prepareWithFake({ ...MINILM_ON });
    const bundle = bundleOf(prepared);
    await expect(bundle.toolExecutor.execute("search_help", '{"query":"target"}', ctxOf(live()))).rejects.toThrow(/preloadModels/);
    expect(loads()).toBe(0);
  });

  it("stops search_help promptly when the signal of the tool call aborts", async () => {
    const { prepared } = prepareWithFake({ ...MINILM_ON });
    await prepared.preloadModels();
    const bundle = bundleOf(prepared);
    const pre = new AbortController();
    pre.abort();
    await expect(bundle.toolExecutor.execute("search_help", '{"query":"target"}', ctxOf(pre.signal))).rejects.toThrow(/aborted/);
    const mid = new AbortController();
    const pending = bundle.toolExecutor.execute("search_help", '{"query":"hang"}', ctxOf(mid.signal));
    setTimeout(() => mid.abort(), 5);
    await expect(pending).rejects.toThrow(/aborted/);
  });

  it("(i) with helpEmbeddingsDir set to an empty folder and no loader, preloadModels rejects with the download command", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "amadeus-factory-embeddings-"));
    try {
      const prepared = prepareAgentAdapters({ env: { ...MINILM_ON }, helpEmbeddingsDir: dir });
      expect(prepared.helpRetrieverName).toBe("minilm");
      const error = await prepared.preloadModels().then(
        () => null,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(MissingEmbeddingsModelError);
      expect((error as Error).message).toContain(DOWNLOAD_COMMAND);
      expect((error as Error).message).toContain(path.join(dir, "model_quint8_avx2.onnx"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("prepareAgentAdapters keeps the lexical default", () => {
  it.each([[undefined], [""], ["lexical"]])("(a) HELP_RETRIEVER=%j with the help search on gives bm25-lexical and loads no model", async (value) => {
    const env: Record<string, string | undefined> = { ...GROQ, HELP_SEARCH: "on" };
    if (value !== undefined) env.HELP_RETRIEVER = value;
    const { prepared, rec, loads } = prepareWithFake(env);
    expect(prepared.helpSearch).toBe(true);
    expect(prepared.helpRetrieverName).toBe("lexical");
    const infos = rec.calls.filter((c) => c.level === "info" && c.message === "help_search_on");
    expect(infos).toHaveLength(1);
    expect((infos[0]!.fields as Record<string, unknown>).retriever).toBe("bm25-lexical");
    expect(await prepared.preloadModels()).toEqual([]);
    expect(loads()).toBe(0);
    expect(sha256(JSON.stringify(bundleOf(prepared).toolExecutor.definitions))).toBe(HELP_TOOLS_SHA256);
  });

  it("(b) HELP_RETRIEVER=minilm with the help search off gives off, 1 warn, the tools of main and no model load", async () => {
    for (const env of [{ ...GROQ, HELP_RETRIEVER: "minilm" }, { ...GROQ, HELP_SEARCH: "off", HELP_RETRIEVER: "minilm" }]) {
      const { prepared, rec, loads } = prepareWithFake(env);
      expect(prepared.helpSearch).toBe(false);
      expect(prepared.helpRetrieverName).toBe("off");
      const warns = rec.calls.filter((c) => c.level === "warn" && c.message === "help_retriever_needs_help_search");
      expect(warns).toHaveLength(1);
      expect(warns[0]!.fields).toEqual({ retriever: "minilm" });
      expect(rec.calls.filter((c) => c.message === "help_search_on")).toHaveLength(0);
      expect(sha256(JSON.stringify(bundleOf(prepared).toolExecutor.definitions))).toBe(MAIN_TOOLS_SHA256);
      expect(sha256(prepared.systemPrompt)).toBe(MAIN_PROMPT_SHA256);
      expect(await prepared.preloadModels()).toEqual([]);
      expect(loads()).toBe(0);
    }
  });

  it("(b) HELP_SEARCH=on and HELP_RETRIEVER=minilm with the fake LLM keeps the fake tools and loads no model", async () => {
    const { prepared, rec, loads } = prepareWithFake({ HELP_SEARCH: "on", HELP_RETRIEVER: "minilm" });
    expect(prepared.helpSearch).toBe(false);
    expect(prepared.helpRetrieverName).toBe("off");
    expect(rec.calls.filter((c) => c.level === "warn" && c.message === "help_search_needs_real_llm")).toHaveLength(1);
    const warns = rec.calls.filter((c) => c.level === "warn" && c.message === "help_retriever_needs_help_search");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.fields).toEqual({ retriever: "minilm" });
    expect(sha256(JSON.stringify(bundleOf(prepared).toolExecutor.definitions))).toBe(MAIN_FAKE_TOOLS_SHA256);
    expect(sha256(prepared.systemPrompt)).toBe(MAIN_PROMPT_SHA256);
    expect(await prepared.preloadModels()).toEqual([]);
    expect(loads()).toBe(0);
  });

  it("gives helpRetrieverName off and no warn with the default config", async () => {
    for (const env of [{}, { ...GROQ }]) {
      const { prepared, rec, loads } = prepareWithFake(env);
      expect(prepared.helpRetrieverName).toBe("off");
      expect(rec.calls.filter((c) => c.message === "help_retriever_needs_help_search")).toHaveLength(0);
      expect(await prepared.preloadModels()).toEqual([]);
      expect(loads()).toBe(0);
    }
  });

  it("(c) HELP_RETRIEVER=MiniLM throws an Error that names HELP_RETRIEVER, with the help search on and off", () => {
    expect(() => prepareAgentAdapters({ env: { ...GROQ, HELP_SEARCH: "on", HELP_RETRIEVER: "MiniLM" } })).toThrow(/HELP_RETRIEVER/);
    expect(() => prepareAgentAdapters({ env: { ...GROQ, HELP_RETRIEVER: "MiniLM" } })).toThrow(/HELP_RETRIEVER/);
    expect(() => prepareAgentAdapters({ env: { HELP_RETRIEVER: "MiniLM" } })).toThrow(/HELP_RETRIEVER/);
  });
});
