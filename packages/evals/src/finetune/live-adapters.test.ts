import { describe, expect, it } from "vitest";
import { createDataRunAdapter } from "./live-adapters.js";

describe("createDataRunAdapter", () => {
  it.each([
    ["groq", "openai/gpt-oss-120b"],
    ["cloudflare", "@cf/openai/gpt-oss-20b"],
    ["local", "qwen3-4b-instruct-2507"],
  ] as const)("makes the server adapter for %s and sends no request", (provider, model) => {
    const adapter = createDataRunAdapter({
      provider,
      model,
      temperature: 0,
      apiKey: "test-key-not-real",
      accountId: "test-account",
      baseUrl: "http://127.0.0.1:1",
    });
    expect(adapter).toMatchObject({ name: provider, model });
  });
});
