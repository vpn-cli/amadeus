import { GroqLlmAdapter } from "@amadeus/server/src/adapters/llm/groq.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveSummaryAdapter, summaryAdapterEnv } from "./live-adapter.js";

/**
 * Locked test of the verifier (run 20261228-1539-sumeval, subtask S4). It checks the live adapter of
 * the summary eval. The tests only make the adapters. No test calls stream, so no test sends a request.
 */

describe("summaryAdapterEnv", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gives exactly the variables of the provider, and never reads the environment of the process", () => {
    vi.stubEnv("GROQ_API_KEY", "from-process-env");
    vi.stubEnv("LOCAL_LLM_BASE_URL", "http://127.0.0.1:9999");
    vi.stubEnv("LLM_PROVIDER", "fake");

    expect(summaryAdapterEnv({ provider: "groq", model: "openai/gpt-oss-20b", apiKey: "test-key", baseUrl: null })).toStrictEqual({
      LLM_PROVIDER: "groq",
      GROQ_API_KEY: "test-key",
    });
    expect(
      summaryAdapterEnv({ provider: "local", model: "qwen3-4b-instruct-2507", apiKey: "", baseUrl: "http://127.0.0.1:8081" }),
    ).toStrictEqual({
      LLM_PROVIDER: "groq",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081",
    });
    expect(summaryAdapterEnv({ provider: "local", model: "m", apiKey: "", baseUrl: null })).toStrictEqual({
      LLM_PROVIDER: "groq",
      LOCAL_LLM_BASE_URL: "",
    });
  });
});

describe("createLiveSummaryAdapter", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("makes the Groq adapter of the summary model", () => {
    const adapter = createLiveSummaryAdapter({ provider: "groq", model: "openai/gpt-oss-20b", apiKey: "test-key", baseUrl: null });

    expect(adapter).toBeInstanceOf(GroqLlmAdapter);
    expect(adapter.name).toBe("groq");
    expect(adapter.model).toBe("openai/gpt-oss-20b");
  });

  it("makes the local adapter for the local provider", () => {
    const adapter = createLiveSummaryAdapter({
      provider: "local",
      model: "qwen3-4b-instruct-2507",
      apiKey: "",
      baseUrl: "http://127.0.0.1:8081",
    });

    expect(adapter.name).toBe("local");
    expect(adapter.model).toBe("qwen3-4b-instruct-2507");
  });

  it("does not select the fake or demo adapter of the environment of the process", () => {
    vi.stubEnv("VOICE_ADAPTERS", "demo");
    vi.stubEnv("LLM_PROVIDER", "fake");

    const groq = createLiveSummaryAdapter({ provider: "groq", model: "openai/gpt-oss-20b", apiKey: "test-key", baseUrl: null });
    expect(groq.name).toBe("groq");
    expect(groq.name).not.toBe("fake-llm");

    const local = createLiveSummaryAdapter({ provider: "local", model: "m", apiKey: "", baseUrl: "http://127.0.0.1:8081" });
    expect(local.name).toBe("local");
  });

  it("throws an Error that names LOCAL_LLM_BASE_URL for the local provider with no base URL", () => {
    expect(() => createLiveSummaryAdapter({ provider: "local", model: "m", apiKey: "", baseUrl: null })).toThrow(/LOCAL_LLM_BASE_URL/);
  });
});
