import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import {
  CALLER_MAX_TOKENS,
  CALLER_TEMPERATURE,
  CallerConfigError,
  DEFAULT_CALLER_MODEL,
  resolveCallerConfig,
} from "./config.js";

function configError(options: Parameters<typeof resolveCallerConfig>[0]): unknown {
  try {
    resolveCallerConfig(options);
  } catch (caught) {
    return caught;
  }
  return null;
}

describe("resolveCallerConfig", () => {
  it("gives the default caller model openai/gpt-oss-20b, temperature 0 and maxTokens 1024", () => {
    const entry = DEFAULT_SESSION_CONFIG.llmModels.find((model) => model.model === "openai/gpt-oss-20b");
    expect(entry).toBeDefined();
    expect(DEFAULT_CALLER_MODEL).toBe("openai/gpt-oss-20b");
    expect(CALLER_TEMPERATURE).toBe(0);
    expect(CALLER_MAX_TOKENS).toBe(1024);

    const config = resolveCallerConfig();
    expect(config.model).toBe("openai/gpt-oss-20b");
    expect(config.temperature).toBe(0);
    expect(config.maxTokens).toBe(1024);
    expect(config.reasoningEffort).toBe(entry?.reasoningEffort);
    expect(config.reasoningFormat).toBe(entry?.reasoningFormat);

    expect(resolveCallerConfig({ model: " openai/gpt-oss-120b " }).model).toBe("openai/gpt-oss-120b");
  });

  it("has a default caller model that is not the primary model under test", () => {
    expect(DEFAULT_SESSION_CONFIG.llmModels[0]?.model).toBe("qwen/qwen3.8-27b");
    expect(DEFAULT_CALLER_MODEL).not.toBe(DEFAULT_SESSION_CONFIG.llmModels[0]?.model);
  });

  it("rejects an empty model with CallerConfigError", () => {
    for (const model of ["", "   "]) {
      const error = configError({ model });
      expect(error).toBeInstanceOf(CallerConfigError);
      expect((error as Error).name).toBe("CallerConfigError");
      expect((error as Error).message).toBe("The caller model is empty.");
    }
  });

  it("rejects the first model of the list (the primary model under test) with CallerConfigError", () => {
    const error = configError({ model: "qwen/qwen3.8-27b" });
    expect(error).toBeInstanceOf(CallerConfigError);
    expect((error as Error).message).toBe(
      "The caller model qwen/qwen3.8-27b is the primary model under test. Use a different model as the caller.",
    );

    const list = [{ provider: "groq" as const, model: DEFAULT_CALLER_MODEL, reasoningEffort: "low" }];
    expect(() => resolveCallerConfig({ llmModels: list })).toThrow(CallerConfigError);
    // A model that is in the list, but not first, is a valid caller model.
    expect(resolveCallerConfig({ model: "qwen/qwen3.8-27b", llmModels: [...list, ...DEFAULT_SESSION_CONFIG.llmModels] }).model).toBe(
      "qwen/qwen3.8-27b",
    );
  });

  it("gives no reasoning keys for a model with no entry", () => {
    const config = resolveCallerConfig({ model: "other/model" });
    expect(config).toEqual({ model: "other/model", temperature: 0, maxTokens: 1024 });
    expect("reasoningEffort" in config).toBe(false);
    expect("reasoningFormat" in config).toBe(false);
  });

  it("gives no reasoningFormat for an entry that has none", () => {
    const config = resolveCallerConfig({
      model: "models/gemini-3.5-flash-lite",
      llmModels: [
        ...DEFAULT_SESSION_CONFIG.llmModels,
        { provider: "gemini" as const, model: "models/gemini-3.5-flash-lite", reasoningEffort: "minimal" },
      ],
    });
    expect(config.reasoningEffort).toBe("minimal");
    expect("reasoningFormat" in config).toBe(false);
  });
});
