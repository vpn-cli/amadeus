import { describe, expect, it } from "vitest";
import {
  DEFAULT_LLM_MODELS,
  DEFAULT_SESSION_CONFIG,
  LlmModelEntrySchema,
  parseLlmModels,
} from "./config.js";

describe("session config llmModels", () => {
  it("defines the expected 4-entry default LLM failover chain", () => {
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
      {
        provider: "gemini",
        model: "models/gemini-3.5-flash-lite",
        reasoningEffort: "minimal",
      },
    ]);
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
