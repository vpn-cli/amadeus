import { GroqLlmAdapter } from "@amadeus/server/src/adapters/llm/groq.js";
import { describe, expect, it } from "vitest";
import { resolveCallerConfig } from "./config.js";
import { createLiveCallerAdapter } from "./live-adapter.js";

describe("createLiveCallerAdapter", () => {
  it("makes an adapter for the caller model and sends no request", () => {
    // The test only makes the adapter. It calls no stream, so it sends no request and needs no key.
    const adapter = createLiveCallerAdapter({ apiKey: "test-key", config: resolveCallerConfig() });

    expect(adapter).toBeInstanceOf(GroqLlmAdapter);
    expect(adapter.model).toBe("openai/gpt-oss-20b");
    expect(adapter.name).toBe("groq");
  });

  it("uses the model of the config", () => {
    const adapter = createLiveCallerAdapter({
      apiKey: "test-key",
      config: resolveCallerConfig({ model: "openai/gpt-oss-120b" }),
    });

    expect(adapter).toBeInstanceOf(GroqLlmAdapter);
    expect(adapter.model).toBe("openai/gpt-oss-120b");
  });
});
