import { describe, expect, it } from "vitest";
import {
  DEFAULT_LLM_MODELS,
  DEFAULT_SESSION_CONFIG,
  LLM_ENTRY_MAX_MAX_TOKENS,
  LLM_ENTRY_MAX_TEMPERATURE,
  LLM_ENTRY_MIN_MAX_TOKENS,
  LLM_ENTRY_MIN_TEMPERATURE,
  LlmModelEntrySchema,
  parseLlmModels,
} from "./config.js";

const LOCAL = { provider: "local", model: "qwen3-4b-instruct-2507", reasoningEffort: "low" } as const;

describe("session config llmModels", () => {
  it("defines the expected 3-entry default LLM failover chain", () => {
    expect(DEFAULT_SESSION_CONFIG.llmModels).toEqual(DEFAULT_LLM_MODELS);
    expect(DEFAULT_SESSION_CONFIG.llmModels).toEqual([
      {
        provider: "groq",
        model: "qwen/qwen3.8-27b",
        reasoningEffort: "low",
        reasoningFormat: "parsed",
      },
      {
        provider: "groq",
        model: "openai/gpt-oss-120b",
        reasoningEffort: "low",
        reasoningFormat: "parsed",
      },
      {
        provider: "groq",
        model: "openai/gpt-oss-20b",
        reasoningEffort: "low",
        reasoningFormat: "parsed",
      },
    ]);
  });

  it("parses cloudflare and local entries", () => {
    expect(
      parseLlmModels([
        {
          provider: "cloudflare",
          model: "@cf/google/gemma-4-26b-a4b-it",
          reasoningEffort: "low",
        },
        {
          provider: "local",
          model: "qwen3-4b-instruct",
          reasoningEffort: "low",
        },
      ]),
    ).toEqual([
      {
        provider: "cloudflare",
        model: "@cf/google/gemma-4-26b-a4b-it",
        reasoningEffort: "low",
      },
      {
        provider: "local",
        model: "qwen3-4b-instruct",
        reasoningEffort: "low",
      },
    ]);
  });

  it("rejects the provider openrouter", () => {
    expect(() =>
      parseLlmModels([
        {
          provider: "openrouter",
          model: "x",
          reasoningEffort: "low",
        },
      ]),
    ).toThrow();
  });

  it("requires reasoningEffort and allows optional reasoningFormat", () => {
    expect(
      LlmModelEntrySchema.parse({
        provider: "gemini",
        model: "models/gemini-3.5-flash-lite",
        reasoningEffort: "minimal",
      }),
    ).toEqual({
      provider: "gemini",
      model: "models/gemini-3.5-flash-lite",
      reasoningEffort: "minimal",
    });

    expect(
      LlmModelEntrySchema.parse({
        provider: "groq",
        model: "qwen/qwen3.8-27b",
        reasoningEffort: "low",
        reasoningFormat: "hidden",
      }),
    ).toEqual({
      provider: "groq",
      model: "qwen/qwen3.8-27b",
      reasoningEffort: "low",
      reasoningFormat: "hidden",
    });

    expect(() =>
      LlmModelEntrySchema.parse({
        provider: "groq",
        model: "qwen/qwen3.8-27b",
      }),
    ).toThrow();

    expect(() =>
      LlmModelEntrySchema.parse({
        provider: "groq",
        model: "qwen/qwen3.8-27b",
        reasoningEffort: "   ",
      }),
    ).toThrow();
  });

  it("keeps the optional temperature and maxTokens of an entry, and adds no key when they are absent", () => {
    expect(
      parseLlmModels([
        { ...LOCAL, temperature: 0, maxTokens: 128 },
        { ...LOCAL, temperature: 2, maxTokens: 16 },
        { ...LOCAL, temperature: 0.7, maxTokens: 4096 },
        { ...LOCAL, temperature: 1 },
        { ...LOCAL, maxTokens: 300 },
        LOCAL,
      ]),
    ).toEqual([
      { ...LOCAL, temperature: 0, maxTokens: 128 },
      { ...LOCAL, temperature: 2, maxTokens: 16 },
      { ...LOCAL, temperature: 0.7, maxTokens: 4096 },
      { ...LOCAL, temperature: 1 },
      { ...LOCAL, maxTokens: 300 },
      LOCAL,
    ]);
    const [withoutFields] = parseLlmModels([LOCAL]);
    expect(withoutFields !== undefined && "temperature" in withoutFields).toBe(false);
    expect(withoutFields !== undefined && "maxTokens" in withoutFields).toBe(false);
  });

  it("rejects a temperature out of 0 to 2 and a maxTokens out of 16 to 4096 or not whole", () => {
    expect(LLM_ENTRY_MIN_TEMPERATURE).toBe(0);
    expect(LLM_ENTRY_MAX_TEMPERATURE).toBe(2);
    expect(LLM_ENTRY_MIN_MAX_TOKENS).toBe(16);
    expect(LLM_ENTRY_MAX_MAX_TOKENS).toBe(4096);
    for (const temperature of [-0.1, 2.1, "0.5", null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => parseLlmModels([{ ...LOCAL, temperature }])).toThrow();
    }
    for (const maxTokens of [15, 4097, 100.5, 0, -1, "128", null, Number.NaN]) {
      expect(() => parseLlmModels([{ ...LOCAL, maxTokens }])).toThrow();
    }
  });

  it("rejects invalid provider, reasoningFormat, or empty chain", () => {
    expect(() => parseLlmModels([])).toThrow();
    expect(() =>
      parseLlmModels([
        {
          provider: "openai",
          model: "gpt-4o",
          reasoningEffort: "low",
        },
      ]),
    ).toThrow();
    expect(() =>
      parseLlmModels([
        {
          provider: "groq",
          model: "qwen/qwen3.8-27b",
          reasoningEffort: "low",
          reasoningFormat: "raw",
        },
      ]),
    ).toThrow();
  });
});
