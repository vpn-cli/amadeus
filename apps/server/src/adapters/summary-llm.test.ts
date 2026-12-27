import type { FastifyBaseLogger } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { DEFAULT_LLM_MODELS } from "../session/config.js";
import { parseSummaryReply } from "../summary/parse.js";
import {
  createSummaryLlmAdapter,
  FAKE_SUMMARY_REPLY,
  prepareAgentAdapters,
  resolveAdapterSelection,
} from "./factory.js";
import { FakeLlmAdapter } from "./fakes/fake-llm.js";
import type { GroqLlmAdapterOptions } from "./llm/groq.js";
import type { LlmAdapter, LlmStreamEvent } from "./types.js";

/**
 * Records the options of each GroqLlmAdapter and each agent of
 * createGroqHttpAgent. The adapter is the real class, so its name and model are
 * real. No test calls stream on a groq adapter, so no test makes a network call.
 */
const recorded = vi.hoisted(() => ({
  groqOptions: [] as GroqLlmAdapterOptions[],
  agents: [] as { close(): Promise<void> }[],
}));

vi.mock("./llm/groq.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./llm/groq.js")>();
  class RecordingGroqLlmAdapter extends actual.GroqLlmAdapter {
    constructor(options: GroqLlmAdapterOptions) {
      recorded.groqOptions.push(options);
      super(options);
    }
  }
  return {
    ...actual,
    GroqLlmAdapter: RecordingGroqLlmAdapter,
    createGroqHttpAgent: () => {
      const agent = actual.createGroqHttpAgent();
      recorded.agents.push(agent);
      return agent;
    },
  };
});

const GROQ_ENV = { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key" } as const;

function newScheduler(): VirtualTimerScheduler {
  return new VirtualTimerScheduler(new VirtualClock());
}

function lastGroqOptions(): GroqLlmAdapterOptions {
  const options = recorded.groqOptions.at(-1);
  if (options === undefined) {
    throw new Error("no GroqLlmAdapter was made");
  }
  return options;
}

function createTestLogger(): FastifyBaseLogger {
  const logger = {
    level: "silent",
    fatal: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    silent: vi.fn(),
    child: () => logger,
  };
  return logger as unknown as FastifyBaseLogger;
}

async function streamText(
  adapter: LlmAdapter,
  scheduler: VirtualTimerScheduler,
): Promise<{ readonly text: string; readonly events: readonly LlmStreamEvent[] }> {
  const controller = new AbortController();
  const events: LlmStreamEvent[] = [];
  const reading = (async () => {
    for await (const event of adapter.stream(
      [
        { role: "system", content: "summary system prompt" },
        { role: "user", content: "transcript" },
      ],
      [],
      controller.signal,
    )) {
      events.push(event);
    }
  })();
  for (let i = 0; i < 20; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    scheduler.advanceBy(1000);
  }
  await reading;
  const text = events
    .map((event) => (event.type === "token" ? event.text : ""))
    .join("");
  return { text, events };
}

beforeEach(() => {
  recorded.groqOptions.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await Promise.all(recorded.agents.map((agent) => agent.close()));
});

describe("FAKE_SUMMARY_REPLY", () => {
  it("is a valid summary reply with all 4 fields", () => {
    const parsed = parseSummaryReply(FAKE_SUMMARY_REPLY);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.fields.intent).toBe(
        "Fake summary: the caller spoke with the agent.",
      );
      expect(parsed.fields.orders).toEqual([]);
      expect(parsed.fields.result).toBe(
        "Fake summary: no real model wrote this text.",
      );
    }
  });
});

describe("createSummaryLlmAdapter: fake provider", () => {
  it("gives a FakeLlmAdapter with the model of the options that replies FAKE_SUMMARY_REPLY", async () => {
    const scheduler = newScheduler();
    const adapter = createSummaryLlmAdapter({
      model: "fake-summary",
      scheduler,
      env: {},
    });
    expect(adapter).toBeInstanceOf(FakeLlmAdapter);
    expect(Object.getPrototypeOf(adapter)).toBe(FakeLlmAdapter.prototype);
    expect(adapter.name).toBe("fake-llm");
    expect(adapter.model).toBe("fake-summary");

    const first = await streamText(adapter, scheduler);
    expect(first.text).toBe(FAKE_SUMMARY_REPLY);
    expect(first.events.at(-1)?.type).toBe("done");

    // Each call gives the same reply.
    const second = await streamText(adapter, scheduler);
    expect(second.text).toBe(FAKE_SUMMARY_REPLY);
    expect((adapter as FakeLlmAdapter).recordedCalls).toHaveLength(2);
    expect((adapter as FakeLlmAdapter).recordedCalls[0]?.tools).toEqual([]);
    expect((adapter as FakeLlmAdapter).recordedCalls[0]?.model).toBe(
      "fake-summary",
    );
  });

  it("reads no key and makes no groq adapter for the fake provider", () => {
    const adapter = createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      scheduler: newScheduler(),
      env: { VOICE_ADAPTERS: "fake", GROQ_API_KEY: undefined },
      promptVersion: "summary-v1",
      logger: createTestLogger(),
    });
    expect(adapter.name).toBe("fake-llm");
    expect(adapter.model).toBe("openai/gpt-oss-20b");
    expect(recorded.groqOptions).toHaveLength(0);
  });

  it("LLM_PROVIDER=fake wins over VOICE_ADAPTERS=real", () => {
    const adapter = createSummaryLlmAdapter({
      model: "fake-summary",
      scheduler: newScheduler(),
      env: { VOICE_ADAPTERS: "real", LLM_PROVIDER: "fake" },
    });
    expect(adapter.name).toBe("fake-llm");
  });

  it("uses process.env when the options give no env", () => {
    vi.stubEnv("VOICE_ADAPTERS", "fake");
    vi.stubEnv("LLM_PROVIDER", "");
    const adapter = createSummaryLlmAdapter({
      model: "env-default",
      scheduler: newScheduler(),
    });
    expect(adapter.name).toBe("fake-llm");
    expect(adapter.model).toBe("env-default");
  });

  it("uses process.env for the groq provider when the options give no env", () => {
    vi.stubEnv("VOICE_ADAPTERS", "fake");
    vi.stubEnv("LLM_PROVIDER", "groq");
    vi.stubEnv("GROQ_API_KEY", "env-test-key");
    const adapter = createSummaryLlmAdapter({
      model: "my/unknown-model",
      scheduler: newScheduler(),
    });
    expect(adapter.name).toBe("groq");
    expect(lastGroqOptions().apiKey).toBe("env-test-key");
  });
});

describe("createSummaryLlmAdapter: groq provider", () => {
  it("a model with a groq entry gets maxTokens 1024, temperature 0, its reasoning options and a new agent", () => {
    const entry = DEFAULT_LLM_MODELS.find(
      (m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b",
    );
    expect(entry).toBeDefined();
    const agentsBefore = recorded.agents.length;

    const adapter = createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      scheduler: newScheduler(),
      env: GROQ_ENV,
    });
    expect(adapter.name).toBe("groq");
    expect(adapter.model).toBe("openai/gpt-oss-20b");

    const options = lastGroqOptions();
    expect(options.apiKey).toBe("test-key");
    expect(options.model).toBe("openai/gpt-oss-20b");
    expect(options.maxTokens).toBe(1024);
    expect(options.temperature).toBe(0);
    expect(options.reasoningEffort).toBe(entry?.reasoningEffort);
    expect(options.reasoningFormat).toBe(entry?.reasoningFormat);
    expect(recorded.agents).toHaveLength(agentsBefore + 1);
    expect(options.dispatcher).toBe(recorded.agents.at(-1));
  });

  it("a model with no entry gets no reasoning options and does not throw", () => {
    const adapter = createSummaryLlmAdapter({
      model: "my/unknown-model",
      scheduler: newScheduler(),
      env: GROQ_ENV,
    });
    expect(adapter.name).toBe("groq");
    expect(adapter.model).toBe("my/unknown-model");
    const options = lastGroqOptions();
    expect("reasoningEffort" in options).toBe(false);
    expect("reasoningFormat" in options).toBe(false);
    expect(options.maxTokens).toBe(1024);
    expect(options.temperature).toBe(0);
  });

  it("a model with only a non-groq entry gets no reasoning options", () => {
    const model = "models/gemini-3.5-flash-lite";
    expect(DEFAULT_LLM_MODELS.some((m) => m.provider === "groq" && m.model === model)).toBe(false);
    createSummaryLlmAdapter({
      model,
      scheduler: newScheduler(),
      env: GROQ_ENV,
    });
    const options = lastGroqOptions();
    expect("reasoningEffort" in options).toBe(false);
    expect("reasoningFormat" in options).toBe(false);
  });

  it("passes promptVersion and logger when the options give them", () => {
    const logger = createTestLogger();
    createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      scheduler: newScheduler(),
      env: GROQ_ENV,
      promptVersion: "summary-v1",
      logger,
    });
    const options = lastGroqOptions();
    expect(options.promptVersion).toBe("summary-v1");
    expect(options.logger).toBe(logger);
  });

  it("passes no promptVersion and no logger when the options do not give them", () => {
    createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      scheduler: newScheduler(),
      env: GROQ_ENV,
    });
    const options = lastGroqOptions();
    expect("promptVersion" in options).toBe(false);
    expect("logger" in options).toBe(false);
  });

  it("VOICE_ADAPTERS=real with no LLM_PROVIDER gives the groq adapter", () => {
    const adapter = createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      scheduler: newScheduler(),
      env: { VOICE_ADAPTERS: "real", GROQ_API_KEY: "test-key" },
    });
    expect(adapter.name).toBe("groq");
    expect(resolveAdapterSelection({ VOICE_ADAPTERS: "real" }).llm).toBe("groq");
  });

  it("throws an Error that names GROQ_API_KEY when the key is absent or blank", () => {
    for (const key of [undefined, "", "   "]) {
      expect(() =>
        createSummaryLlmAdapter({
          model: "openai/gpt-oss-20b",
          scheduler: newScheduler(),
          env: { LLM_PROVIDER: "groq", GROQ_API_KEY: key },
        }),
      ).toThrow(/GROQ_API_KEY/);
    }
    expect(recorded.groqOptions).toHaveLength(0);
  });

  it("a wrong LLM_PROVIDER value throws", () => {
    expect(() =>
      createSummaryLlmAdapter({
        model: "openai/gpt-oss-20b",
        scheduler: newScheduler(),
        env: { LLM_PROVIDER: "openai" },
      }),
    ).toThrow();
  });
});

describe("createSummaryLlmAdapter: local provider", () => {
  const LOCAL_ENV = { LLM_PROVIDER: "groq", LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081/v1/" } as const;

  it("gives the local adapter with the base URL, maxTokens 1024, temperature 0, no key and a new agent", () => {
    const agentsBefore = recorded.agents.length;
    const logger = createTestLogger();
    const adapter = createSummaryLlmAdapter({
      model: "qwen3-4b-instruct-2507",
      provider: "local",
      scheduler: newScheduler(),
      // No GROQ_API_KEY: the local provider reads no key.
      env: LOCAL_ENV,
      promptVersion: "summary-v1",
      logger,
    });
    expect(adapter.name).toBe("local");
    expect(adapter.model).toBe("qwen3-4b-instruct-2507");
    const options = lastGroqOptions();
    expect(options.name).toBe("local");
    expect(options.apiKey).toBe("");
    expect(options.baseUrl).toBe("http://127.0.0.1:8081/v1");
    expect(options.model).toBe("qwen3-4b-instruct-2507");
    expect(options.maxTokens).toBe(1024);
    expect(options.temperature).toBe(0);
    expect("reasoningEffort" in options).toBe(false);
    expect("reasoningFormat" in options).toBe(false);
    expect(options.promptVersion).toBe("summary-v1");
    expect(options.logger).toBe(logger);
    expect(recorded.agents).toHaveLength(agentsBefore + 1);
    expect(options.dispatcher).toBe(recorded.agents.at(-1));
  });

  it("a model with a groq entry still gets no reasoning options with the local provider", () => {
    createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      provider: "local",
      scheduler: newScheduler(),
      env: LOCAL_ENV,
    });
    const options = lastGroqOptions();
    expect(options.name).toBe("local");
    expect("reasoningEffort" in options).toBe(false);
    expect("reasoningFormat" in options).toBe(false);
  });

  it("throws an Error that names LOCAL_LLM_BASE_URL when it is absent or blank", () => {
    for (const value of [undefined, "", "   "]) {
      expect(() =>
        createSummaryLlmAdapter({
          model: "qwen3-4b-instruct-2507",
          provider: "local",
          scheduler: newScheduler(),
          env: { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key", LOCAL_LLM_BASE_URL: value },
        }),
      ).toThrow(/LOCAL_LLM_BASE_URL/);
    }
    expect(recorded.groqOptions).toHaveLength(0);
  });

  it("throws an Error that names LOCAL_LLM_BASE_URL when it is not an http or https URL", () => {
    for (const value of ["not a url", "ftp://127.0.0.1:8081/v1"]) {
      expect(() =>
        createSummaryLlmAdapter({
          model: "qwen3-4b-instruct-2507",
          provider: "local",
          scheduler: newScheduler(),
          env: { LLM_PROVIDER: "groq", LOCAL_LLM_BASE_URL: value },
        }),
      ).toThrow(/Invalid LOCAL_LLM_BASE_URL/);
    }
    expect(recorded.groqOptions).toHaveLength(0);
  });

  it("the fake and demo LLM selections give the fake summary adapter, also with the local provider", () => {
    for (const env of [{ VOICE_ADAPTERS: "fake" }, { VOICE_ADAPTERS: "demo" }, { LLM_PROVIDER: "fake" }]) {
      const adapter = createSummaryLlmAdapter({
        model: "qwen3-4b-instruct-2507",
        provider: "local",
        scheduler: newScheduler(),
        env,
      });
      expect(adapter.name).toBe("fake-llm");
    }
    expect(recorded.groqOptions).toHaveLength(0);
  });

  it("the provider groq is the same as no provider, and ignores LOCAL_LLM_BASE_URL", () => {
    const adapter = createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      provider: "groq",
      scheduler: newScheduler(),
      env: { ...GROQ_ENV, LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081/v1" },
    });
    expect(adapter.name).toBe("groq");
    expect(lastGroqOptions().apiKey).toBe("test-key");
    expect(lastGroqOptions().baseUrl).toBeUndefined();
  });
});

describe("createSummaryLlmAdapter: the call adapters do not change", () => {
  it("prepareAgentAdapters still gives the call chain with its own options", () => {
    const prepared = prepareAgentAdapters({
      env: { VOICE_ADAPTERS: "fake", LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key" },
    });
    const scheduler = newScheduler();
    recorded.groqOptions.length = 0;
    prepared.createAdapters({
      sessionId: "s-summary-llm",
      clock: new VirtualClock(),
      scheduler,
      config: prepared.sessionConfig,
    });
    expect(recorded.groqOptions.length).toBeGreaterThan(0);
    for (const options of recorded.groqOptions) {
      expect(options.maxTokens).toBeUndefined();
      expect(options.temperature).toBeUndefined();
    }
  });
});
