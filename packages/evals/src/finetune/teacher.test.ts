import { describe, expect, it } from "vitest";
import { checkTeacher, HOSTED_TEACHERS } from "./teacher.js";

describe("checkTeacher", () => {
  it.each([
    ["groq", "openai/gpt-oss-120b"],
    ["groq", "openai/gpt-oss-20b"],
    ["groq", "qwen/qwen3.8-27b"],
    ["cloudflare", "@cf/openai/gpt-oss-20b"],
  ])("allows %s %s with the licence Apache-2.0", (provider, model) => {
    expect(checkTeacher({ provider, model })).toEqual({ allowed: true, licence: "Apache-2.0" });
    expect(checkTeacher({ provider, model, licence: "Apache-2.0" })).toEqual({ allowed: true, licence: "Apache-2.0" });
  });

  it("has exactly 4 hosted teachers", () => {
    expect(HOSTED_TEACHERS).toHaveLength(4);
  });

  it.each(["Apache-2.0", "MIT"])("allows a local model with the licence %s", (licence) => {
    expect(checkTeacher({ provider: "local", model: "qwen3-4b-instruct-2507", licence })).toEqual({
      allowed: true,
      licence,
    });
  });

  it.each([
    ["gemini", "gemini-3-flash", undefined, "Gemini API terms"],
    ["local", "gemini-nano", "MIT", "Gemini API terms"],
    ["groq", "llama-3.3-70b-versatile", undefined, "name rule"],
    ["local", "Meta-Llama-3.2-3B", "MIT", "name rule"],
    ["local", "gemma-2-9b-it", "Apache-2.0", "derivative rule"],
    ["local", "gemma-3n-e4b", "Apache-2.0", "derivative rule"],
    ["local", "ministral-8b-2410", "Apache-2.0", "Mistral Research License"],
    ["local", "qwen3-4b", undefined, "an absent licence"],
    ["local", "qwen3-4b", "CC-BY-NC-4.0", "not CC-BY-NC-4.0"],
    ["local", " ", "MIT", "no model"],
    ["groq", "openai/gpt-oss-20b", "MIT", "the licence is Apache-2.0"],
    ["cloudflare", "openai/gpt-oss-120b", undefined, "not in the allow-list"],
    ["anthropic", "some-model", "MIT", "not in the allow-list"],
  ])("refuses %s %s with the licence %s in one line", (provider, model, licence, rule) => {
    const decision = checkTeacher({ provider, model, licence });
    expect(decision.allowed).toBe(false);
    const reason = decision.allowed ? "" : decision.reason;
    expect(reason).toContain(rule);
    expect(reason).not.toContain("\n");
  });

  it("does not apply the derivative rule to Gemma 4, which has the licence Apache-2.0", () => {
    expect(checkTeacher({ provider: "local", model: "gemma-4-12b", licence: "Apache-2.0" }).allowed).toBe(true);
  });
});
