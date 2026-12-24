import { GroqLlmAdapter } from "@amadeus/server/src/adapters/llm/groq.js";
import { describe, expect, it } from "vitest";
import { resolveJudgeConfig } from "./config.js";
import { createLiveJudgeAdapter } from "./live-adapter.js";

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
