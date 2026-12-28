import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveSummaryAdapter, summaryAdapterEnv } from "./live-adapter.js";

/**
 * Tests of the live adapter of the summary quality eval. The tests only make the adapters. No test
 * calls the stream method, so no test sends a request to a provider.
 */

const LOCAL_URL = "http://127.0.0.1:8081";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("summaryAdapterEnv", () => {
  it("gives exactly LLM_PROVIDER and GROQ_API_KEY for groq", () => {
    expect(summaryAdapterEnv({ provider: "groq", model: "openai/gpt-oss-20b", apiKey: "test-key", baseUrl: null })).toStrictEqual({
      LLM_PROVIDER: "groq",
      GROQ_API_KEY: "test-key",
    });
  });

  it("gives exactly LLM_PROVIDER and LOCAL_LLM_BASE_URL for local", () => {
    expect(summaryAdapterEnv({ provider: "local", model: "qwen3-4b-instruct-2507", apiKey: "", baseUrl: LOCAL_URL })).toStrictEqual({
      LLM_PROVIDER: "groq",
      LOCAL_LLM_BASE_URL: LOCAL_URL,
    });
  });

  it("does not copy a variable of the environment of the process", () => {
    vi.stubEnv("GROQ_API_KEY", "key-of-the-process");
    vi.stubEnv("VOICE_ADAPTERS", "demo");

    const env = summaryAdapterEnv({ provider: "groq", model: "openai/gpt-oss-20b", apiKey: "test-key", baseUrl: null });
    expect(env).toStrictEqual({ LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key" });
    expect(Object.values(env)).not.toContain("key-of-the-process");
  });
});

describe("createLiveSummaryAdapter", () => {
  it("gives the groq adapter of the summary model", () => {
    const adapter = createLiveSummaryAdapter({ provider: "groq", model: "openai/gpt-oss-20b", apiKey: "test-key", baseUrl: null });

    expect(adapter.name).toBe("groq");
    expect(adapter.model).toBe("openai/gpt-oss-20b");
  });

  it("gives the local adapter for the local provider", () => {
    const adapter = createLiveSummaryAdapter({ provider: "local", model: "qwen3-4b-instruct-2507", apiKey: "", baseUrl: LOCAL_URL });

    expect(adapter.name).toBe("local");
  });

  it("gives the groq adapter, not fake-llm, when the process selects the demo or fake adapters", () => {
    vi.stubEnv("VOICE_ADAPTERS", "demo");
    vi.stubEnv("LLM_PROVIDER", "fake");

    const adapter = createLiveSummaryAdapter({ provider: "groq", model: "openai/gpt-oss-20b", apiKey: "test-key", baseUrl: null });
    expect(adapter.name).toBe("groq");
    expect(adapter.name).not.toBe("fake-llm");
  });
});
