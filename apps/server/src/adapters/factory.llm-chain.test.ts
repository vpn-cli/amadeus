import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { SystemClock } from "../runtime/clock.js";
import { NodeTimerScheduler } from "../runtime/timers.js";
import { DEFAULT_LLM_MODELS } from "../session/config.js";
import {
  LLM_PROVIDER_ENV_VARS,
  loadLlmModels,
  prepareAgentAdapters,
  type PreparedAgentAdapters,
} from "./factory.js";
import { cloudflareBaseUrl } from "./llm/cloudflare.js";
import { GEMINI_OPENAI_BASE_URL } from "./llm/gemini.js";
import { GroqLlmAdapter } from "./llm/groq.js";
import { LlmRateLimitRegistry } from "./llm/rate-limits.js";

// This file only reads adapter fields. It sends no request to a provider.
const GROQ_KEY = "test-groq-key";
const GEMINI_KEY = "test-gemini-key";
const CF_TOKEN = "test-cf-token";
const SECRETS = [GROQ_KEY, GEMINI_KEY, CF_TOKEN];

interface LogRecord {
  readonly level: string;
  readonly obj: unknown;
  readonly msg: string | undefined;
}

function createTestLogger(): {
  readonly logger: FastifyBaseLogger;
  readonly records: LogRecord[];
  readonly warnings: () => LogRecord[];
} {
  const records: LogRecord[] = [];
  const mk =
    (level: string) =>
    (obj: unknown, msg?: string): void => {
      records.push({ level, obj, msg });
    };
  const logger = {
    level: "info",
    trace: mk("trace"),
    debug: mk("debug"),
    info: mk("info"),
    warn: mk("warn"),
    error: mk("error"),
    fatal: mk("fatal"),
    silent: mk("silent"),
  } as unknown as FastifyBaseLogger;
  return { logger, records, warnings: () => records.filter((r) => r.level === "warn") };
}

function groqAdapters(prepared: PreparedAgentAdapters, sessionId = "s-chain"): GroqLlmAdapter[] {
  const bundle = prepared.createAdapters({
    sessionId,
    clock: new SystemClock(),
    scheduler: new NodeTimerScheduler(),
    config: prepared.sessionConfig,
  });
  return bundle.llmAdapters.map((a) => {
    expect(a).toBeInstanceOf(GroqLlmAdapter);
    return a as GroqLlmAdapter;
  });
}

const GROQ_ENTRY = {
  provider: "groq",
  model: "qwen/qwen3.8-27b",
  reasoningEffort: "low",
  reasoningFormat: "parsed",
} as const;
const GEMINI_PREFIXED = {
  provider: "gemini",
  model: "models/gemini-3.5-flash-lite",
  reasoningEffort: "minimal",
} as const;
const CF_ENTRY = {
  provider: "cloudflare",
  model: "@cf/google/gemma-4-26b-a4b-it",
  reasoningEffort: "low",
} as const;
const LOCAL_ENTRY = {
  provider: "local",
  model: "qwen3-4b-instruct",
  reasoningEffort: "low",
} as const;

const BASE_ENV = { LLM_PROVIDER: "groq", GROQ_API_KEY: GROQ_KEY } as const;

describe("LLM chain from LLM_MODELS", () => {
  it("lists the variables of each provider", () => {
    expect(LLM_PROVIDER_ENV_VARS).toEqual({
      groq: ["GROQ_API_KEY"],
      gemini: ["GEMINI_API_KEY"],
      cloudflare: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
      local: ["LOCAL_LLM_BASE_URL"],
    });
  });

  it("keeps the default chain of 3 Groq models when LLM_MODELS is absent, also with GEMINI_API_KEY set", () => {
    const { logger, warnings } = createTestLogger();
    const prepared = prepareAgentAdapters({
      env: { ...BASE_ENV, GEMINI_API_KEY: GEMINI_KEY },
      logger,
    });
    expect(DEFAULT_LLM_MODELS).toHaveLength(3);
    expect(prepared.sessionConfig.llmModels).toEqual(DEFAULT_LLM_MODELS);
    const adapters = groqAdapters(prepared);
    expect(adapters.map((a) => a.name)).toEqual(["groq", "groq", "groq"]);
    expect(adapters.map((a) => a.model)).toEqual([
      "qwen/qwen3.8-27b",
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
    ]);
    expect(warnings()).toHaveLength(0);
  });

  it("gives the default chain when LLM_MODELS is empty or only spaces", () => {
    for (const value of ["", "   "]) {
      const prepared = prepareAgentAdapters({ env: { ...BASE_ENV, LLM_MODELS: value } });
      expect(prepared.sessionConfig.llmModels).toEqual(DEFAULT_LLM_MODELS);
    }
  });

  it("loadLlmModels reads LLM_MODELS", () => {
    expect(loadLlmModels({})).toBeUndefined();
    expect(loadLlmModels({ LLM_MODELS: "  " })).toBeUndefined();
    expect(loadLlmModels({ LLM_MODELS: JSON.stringify([CF_ENTRY, LOCAL_ENTRY]) })).toEqual([
      CF_ENTRY,
      LOCAL_ENTRY,
    ]);
    expect(() => loadLlmModels({ LLM_MODELS: "not json" })).toThrow(/^Invalid LLM_MODELS/);
  });

  it("a gemini entry with the models/ prefix and GEMINI_API_KEY becomes a gemini adapter with no prefix", () => {
    const { logger, warnings } = createTestLogger();
    const prepared = prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        GEMINI_API_KEY: GEMINI_KEY,
        LLM_MODELS: JSON.stringify([GROQ_ENTRY, GEMINI_PREFIXED]),
      },
      logger,
    });
    expect(prepared.sessionConfig.llmModels).toEqual([
      GROQ_ENTRY,
      { provider: "gemini", model: "gemini-3.5-flash-lite", reasoningEffort: "minimal" },
    ]);
    const adapters = groqAdapters(prepared);
    expect(adapters).toHaveLength(2);
    expect(adapters[1]!.name).toBe("gemini");
    expect(adapters[1]!.model).toBe("gemini-3.5-flash-lite");
    expect(adapters[1]!.baseUrl).toBe(GEMINI_OPENAI_BASE_URL);
    expect(warnings()).toHaveLength(0);
    expect(JSON.stringify(prepared.sessionConfig)).not.toContain(GEMINI_KEY);
  });

  it("removes a gemini entry when GEMINI_API_KEY is not set, and logs only the variable name", () => {
    for (const geminiKey of [undefined, "   "]) {
      const { logger, records, warnings } = createTestLogger();
      const prepared = prepareAgentAdapters({
        env: {
          ...BASE_ENV,
          ...(geminiKey !== undefined ? { GEMINI_API_KEY: geminiKey } : {}),
          LLM_MODELS: JSON.stringify([GROQ_ENTRY, GEMINI_PREFIXED]),
        },
        logger,
      });
      expect(prepared.sessionConfig.llmModels).toEqual([GROQ_ENTRY]);
      expect(groqAdapters(prepared).map((a) => a.name)).toEqual(["groq"]);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]!.msg).toBe("skipped_llm_models_missing_env");
      expect(warnings()[0]!.obj).toEqual({
        skippedModels: [
          { provider: "gemini", model: "gemini-3.5-flash-lite", missingEnv: ["GEMINI_API_KEY"] },
        ],
      });
      expect(JSON.stringify(records)).not.toContain(GROQ_KEY);
    }
  });

  it("a cloudflare entry with CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN becomes a cloudflare adapter", () => {
    const { logger, warnings } = createTestLogger();
    const prepared = prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        CLOUDFLARE_ACCOUNT_ID: "abc123",
        CLOUDFLARE_API_TOKEN: CF_TOKEN,
        LLM_MODELS: JSON.stringify([CF_ENTRY]),
      },
      logger,
    });
    const adapters = groqAdapters(prepared);
    expect(adapters).toHaveLength(1);
    expect(adapters[0]!.name).toBe("cloudflare");
    expect(adapters[0]!.model).toBe("@cf/google/gemma-4-26b-a4b-it");
    expect(adapters[0]!.baseUrl).toBe(cloudflareBaseUrl("abc123"));
    expect(warnings()).toHaveLength(0);
  });

  it("removes a cloudflare entry with a missing variable and names each missing variable in order", () => {
    const noToken = createTestLogger();
    const a = prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        CLOUDFLARE_ACCOUNT_ID: "abc123",
        LLM_MODELS: JSON.stringify([GROQ_ENTRY, CF_ENTRY]),
      },
      logger: noToken.logger,
    });
    expect(a.sessionConfig.llmModels).toEqual([GROQ_ENTRY]);
    expect(noToken.warnings()[0]!.obj).toEqual({
      skippedModels: [
        { provider: "cloudflare", model: "@cf/google/gemma-4-26b-a4b-it", missingEnv: ["CLOUDFLARE_API_TOKEN"] },
      ],
    });

    const neither = createTestLogger();
    prepareAgentAdapters({
      env: { ...BASE_ENV, LLM_MODELS: JSON.stringify([GROQ_ENTRY, CF_ENTRY]) },
      logger: neither.logger,
    });
    expect(neither.warnings()[0]!.obj).toEqual({
      skippedModels: [
        {
          provider: "cloudflare",
          model: "@cf/google/gemma-4-26b-a4b-it",
          missingEnv: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
        },
      ],
    });

    const noAccount = createTestLogger();
    prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        CLOUDFLARE_API_TOKEN: CF_TOKEN,
        LLM_MODELS: JSON.stringify([GROQ_ENTRY, CF_ENTRY]),
      },
      logger: noAccount.logger,
    });
    expect(noAccount.warnings()[0]!.obj).toEqual({
      skippedModels: [
        { provider: "cloudflare", model: "@cf/google/gemma-4-26b-a4b-it", missingEnv: ["CLOUDFLARE_ACCOUNT_ID"] },
      ],
    });
    expect(JSON.stringify(noAccount.records)).not.toContain(CF_TOKEN);
  });

  it("a local entry with LOCAL_LLM_BASE_URL becomes a local adapter; a wrong URL stops the start", () => {
    const prepared = prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        LOCAL_LLM_BASE_URL: "http://127.0.0.1:8080/v1",
        LLM_MODELS: JSON.stringify([LOCAL_ENTRY]),
      },
    });
    const adapters = groqAdapters(prepared);
    expect(adapters).toHaveLength(1);
    expect(adapters[0]!.name).toBe("local");
    expect(adapters[0]!.model).toBe("qwen3-4b-instruct");
    expect(adapters[0]!.baseUrl).toBe("http://127.0.0.1:8080/v1");

    expect(() =>
      prepareAgentAdapters({
        env: {
          ...BASE_ENV,
          LOCAL_LLM_BASE_URL: "ftp://host/v1",
          LLM_MODELS: JSON.stringify([LOCAL_ENTRY]),
        },
      }),
    ).toThrow(/^Invalid LOCAL_LLM_BASE_URL/);

    const missing = createTestLogger();
    const without = prepareAgentAdapters({
      env: { ...BASE_ENV, LLM_MODELS: JSON.stringify([GROQ_ENTRY, LOCAL_ENTRY]) },
      logger: missing.logger,
    });
    expect(without.sessionConfig.llmModels).toEqual([GROQ_ENTRY]);
    expect(missing.warnings()[0]!.obj).toEqual({
      skippedModels: [
        { provider: "local", model: "qwen3-4b-instruct", missingEnv: ["LOCAL_LLM_BASE_URL"] },
      ],
    });
  });

  it("builds one adapter for each entry of a mixed chain, in the LLM_MODELS order", () => {
    const { logger, warnings } = createTestLogger();
    const prepared = prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        GEMINI_API_KEY: GEMINI_KEY,
        CLOUDFLARE_ACCOUNT_ID: "abc123",
        CLOUDFLARE_API_TOKEN: CF_TOKEN,
        LOCAL_LLM_BASE_URL: "http://127.0.0.1:8080/v1",
        LLM_MODELS: JSON.stringify([GROQ_ENTRY, GEMINI_PREFIXED, CF_ENTRY, LOCAL_ENTRY]),
      },
      logger,
    });
    const adapters = groqAdapters(prepared);
    expect(adapters.map((a) => a.name)).toEqual(["groq", "gemini", "cloudflare", "local"]);
    expect(prepared.sessionConfig.llmModels.map((m) => m.model)).toEqual([
      "qwen/qwen3.8-27b",
      "gemini-3.5-flash-lite",
      "@cf/google/gemma-4-26b-a4b-it",
      "qwen3-4b-instruct",
    ]);
    expect(warnings()).toHaveLength(0);
  });

  it("baseConfig.llmModels wins over LLM_MODELS", () => {
    const prepared = prepareAgentAdapters({
      env: { ...BASE_ENV, LLM_MODELS: JSON.stringify([GROQ_ENTRY]) },
      baseConfig: {
        llmModels: [{ provider: "groq", model: "openai/gpt-oss-20b", reasoningEffort: "low" }],
      },
    });
    expect(prepared.sessionConfig.llmModels.map((m) => m.model)).toEqual(["openai/gpt-oss-20b"]);
  });

  it("throws Invalid LLM_MODELS for text that is not JSON, an unknown provider and an empty array", () => {
    for (const value of [
      "not json",
      '[{"provider":"openrouter","model":"x","reasoningEffort":"low"}]',
      "[]",
    ]) {
      let message = "";
      try {
        prepareAgentAdapters({ env: { ...BASE_ENV, LLM_MODELS: value } });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toMatch(/^Invalid LLM_MODELS/);
      expect(message).not.toContain(GROQ_KEY);
    }
  });

  it("does not read LLM_MODELS for the fake LLM", () => {
    const prepared = prepareAgentAdapters({ env: { LLM_MODELS: "not json" } });
    const bundle = prepared.createAdapters({
      sessionId: "s-fake",
      clock: new SystemClock(),
      scheduler: new NodeTimerScheduler(),
      config: prepared.sessionConfig,
    });
    expect(bundle.llmAdapters.map((a) => a.name)).toEqual(["fake-llm"]);
  });

  it("throws when no entry is left", () => {
    expect(() =>
      prepareAgentAdapters({
        env: { ...BASE_ENV, LLM_MODELS: JSON.stringify([GEMINI_PREFIXED]) },
      }),
    ).toThrow("No usable entries in SessionConfig.llmModels");
  });

  it("gives each LLM adapter of each session the same rate-limit memory", () => {
    const env = {
      ...BASE_ENV,
      GEMINI_API_KEY: GEMINI_KEY,
      CLOUDFLARE_ACCOUNT_ID: "abc123",
      CLOUDFLARE_API_TOKEN: CF_TOKEN,
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:8080/v1",
      LLM_MODELS: JSON.stringify([GROQ_ENTRY, GEMINI_PREFIXED, CF_ENTRY, LOCAL_ENTRY]),
    };
    const reg = new LlmRateLimitRegistry({ now: () => 0 });
    const given = prepareAgentAdapters({ env, llmRateLimits: reg });
    const all = [...groqAdapters(given, "s-1"), ...groqAdapters(given, "s-2")];
    expect(all).toHaveLength(8);
    for (const a of all) {
      expect(a.rateLimits).toBe(reg);
    }

    const byDefault = prepareAgentAdapters({ env });
    const first = groqAdapters(byDefault, "s-3");
    const second = groqAdapters(byDefault, "s-4");
    const shared = first[0]!.rateLimits;
    expect(shared).toBeInstanceOf(LlmRateLimitRegistry);
    for (const a of [...first, ...second]) {
      expect(a.rateLimits).toBe(shared);
    }
  });

  it("writes no key or token value in a log", () => {
    const { logger, records } = createTestLogger();
    prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        GEMINI_API_KEY: GEMINI_KEY,
        CLOUDFLARE_API_TOKEN: CF_TOKEN,
        LLM_MODELS: JSON.stringify([GROQ_ENTRY, GEMINI_PREFIXED, CF_ENTRY, LOCAL_ENTRY]),
      },
      logger,
    });
    expect(records.length).toBeGreaterThan(0);
    const text = JSON.stringify(records);
    for (const secret of SECRETS) {
      expect(text).not.toContain(secret);
    }
  });
});
