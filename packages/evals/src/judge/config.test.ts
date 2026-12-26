import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_JUDGE_MODEL,
  JUDGE_MAX_TOKENS,
  JUDGE_TEMPERATURE,
  JudgeConfigError,
  resolveJudgeConfig,
} from "./config.js";

describe("resolveJudgeConfig", () => {
  it("gives the default judge model openai/gpt-oss-120b", () => {
    const entry = DEFAULT_SESSION_CONFIG.llmModels.find((model) => model.model === "openai/gpt-oss-120b");
    expect(entry).toBeDefined();
    expect(DEFAULT_JUDGE_MODEL).toBe("openai/gpt-oss-120b");
    expect(JUDGE_TEMPERATURE).toBe(0);
    expect(JUDGE_MAX_TOKENS).toBe(1024);

    const config = resolveJudgeConfig();
    expect(config.model).toBe("openai/gpt-oss-120b");
    expect(config.temperature).toBe(0);
    expect(config.maxTokens).toBe(1024);
    expect(config.reasoningEffort).toBe(entry?.reasoningEffort);
    expect(config.reasoningFormat).toBe(entry?.reasoningFormat);

    expect(resolveJudgeConfig({ model: " openai/gpt-oss-20b " }).model).toBe("openai/gpt-oss-20b");
  });

  it("rejects the primary model under test as the judge model", () => {
    expect(DEFAULT_SESSION_CONFIG.llmModels[0]?.model).toBe("qwen/qwen3.8-27b");
    let error: unknown;
    try {
      resolveJudgeConfig({ model: "qwen/qwen3.8-27b" });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(JudgeConfigError);
    expect((error as Error).message).toContain("qwen/qwen3.8-27b");
    expect((error as Error).message).toContain("primary model");

    expect(() => resolveJudgeConfig({ model: "  " })).toThrow(JudgeConfigError);
    expect(() =>
      resolveJudgeConfig({ llmModels: [{ provider: "groq", model: DEFAULT_JUDGE_MODEL, reasoningEffort: "low" }] }),
    ).toThrow(JudgeConfigError);
  });

  it("gives no reasoning keys for a model with no entry", () => {
    const config = resolveJudgeConfig({ model: "other/model" });
    expect(config).toEqual({ model: "other/model", temperature: 0, maxTokens: 1024 });
    expect("reasoningEffort" in config).toBe(false);
    expect("reasoningFormat" in config).toBe(false);
  });
});
