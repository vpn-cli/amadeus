import { GroqLlmAdapter } from "@amadeus/server/src/adapters/llm/groq.js";
import { describe, expect, it } from "vitest";
import { resolveJudgeConfig } from "./config.js";
import { createLiveJudgeAdapter, createLocalJudgeAdapter } from "./live-adapter.js";

describe("createLiveJudgeAdapter", () => {
  it("makes an adapter for the judge model and sends no request", () => {
    // The test only makes the adapter. It calls no stream, so it sends no request and needs no key.
    const adapter = createLiveJudgeAdapter({ apiKey: "test-key", config: resolveJudgeConfig() });

    expect(adapter).toBeInstanceOf(GroqLlmAdapter);
    expect(adapter.model).toBe("openai/gpt-oss-120b");
    expect(adapter.name).toBe("groq");
  });

  it("uses the model of the config", () => {
    const adapter = createLiveJudgeAdapter({
      apiKey: "test-key",
      config: resolveJudgeConfig({ model: "openai/gpt-oss-20b" }),
    });

    expect(adapter.model).toBe("openai/gpt-oss-20b");
  });
});

describe("createLocalJudgeAdapter", () => {
  it("makes a local adapter for the judge model and sends no request", () => {
    const adapter = createLocalJudgeAdapter({
      baseUrl: "http://127.0.0.1:8081/v1",
      config: resolveJudgeConfig({ model: "qwen3-4b-instruct-2507" }),
    });

    expect(adapter).toBeInstanceOf(GroqLlmAdapter);
    expect(adapter.name).toBe("local");
    expect(adapter.model).toBe("qwen3-4b-instruct-2507");
  });

  it("throws an Error that names LOCAL_LLM_BASE_URL for a URL that is not http or https", () => {
    expect(() =>
      createLocalJudgeAdapter({ baseUrl: "ftp://127.0.0.1:8081/v1", config: resolveJudgeConfig({ model: "m" }) }),
    ).toThrow(/Invalid LOCAL_LLM_BASE_URL/);
  });
});
