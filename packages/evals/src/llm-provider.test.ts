import { describe, expect, it } from "vitest";
import {
  DEFAULT_EVAL_LLM_PROVIDER,
  EVAL_LLM_PROVIDERS,
  LOCAL_LLM_BASE_URL_ENV,
  parseEvalLlmProvider,
  readLocalLlmBaseUrl,
} from "./llm-provider.js";

describe("the provider of an eval LLM", () => {
  it("has the providers groq and local, and groq is the default", () => {
    expect(EVAL_LLM_PROVIDERS).toEqual(["groq", "local"]);
    expect(DEFAULT_EVAL_LLM_PROVIDER).toBe("groq");
    expect(LOCAL_LLM_BASE_URL_ENV).toBe("LOCAL_LLM_BASE_URL");
  });

  it("parses only the exact provider names", () => {
    expect(parseEvalLlmProvider("groq")).toBe("groq");
    expect(parseEvalLlmProvider("local")).toBe("local");
    for (const value of ["", " local", "Local", "GROQ", "openai", "fake"]) {
      expect(parseEvalLlmProvider(value)).toBeNull();
    }
  });
});

describe("readLocalLlmBaseUrl", () => {
  it("gives the trimmed URL with no / at the end", async () => {
    expect(await readLocalLlmBaseUrl({ LOCAL_LLM_BASE_URL: " http://127.0.0.1:8081/v1/ " })).toEqual({
      baseUrl: "http://127.0.0.1:8081/v1",
      problem: null,
    });
    expect(await readLocalLlmBaseUrl({ LOCAL_LLM_BASE_URL: "https://llm.example.test/v1" })).toEqual({
      baseUrl: "https://llm.example.test/v1",
      problem: null,
    });
  });

  it("names the variable when it is not set, empty or only spaces", async () => {
    for (const env of [{}, { LOCAL_LLM_BASE_URL: "" }, { LOCAL_LLM_BASE_URL: "   " }]) {
      expect(await readLocalLlmBaseUrl(env)).toEqual({
        baseUrl: null,
        problem: "The environment variable LOCAL_LLM_BASE_URL is not set. No request was sent.",
      });
    }
  });

  it("gives the problem of a value that is not an http or https URL", async () => {
    for (const value of ["not a url", "ftp://127.0.0.1:8081/v1", "file:///c:/x"]) {
      const result = await readLocalLlmBaseUrl({ LOCAL_LLM_BASE_URL: value });
      expect(result.baseUrl).toBeNull();
      expect(result.problem).toMatch(/^Invalid LOCAL_LLM_BASE_URL: .*\nNo request was sent\.$/);
    }
  });
});
