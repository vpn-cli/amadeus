import { describe, expect, it } from "vitest";
import {
  DEFAULT_MODELS_PATH,
  DEFAULT_SESSION_TIMEZONE,
  MissingApiKeyEnvError,
  NEAR_MISS_SHIPPING_PROMPT,
  NEAR_MISS_TIME_PROMPT,
  PROMPT_PROFILES,
  PROMPT_VERSION,
  PROMPT_VERSION_V1,
  PROMPT_VERSION_V2,
  PROMPT_VERSION_V3,
  PROMPT_VERSION_V3_1,
  PROMPT_VERSION_V3_2,
  PROMPT_VERSION_V3_3,
  ORDERS_PARAGRAPH_V3_2,
  ORDERS_PARAGRAPH_V3_3,
  SYSTEM_PROMPT_V3_3T,
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_V1,
  SYSTEM_PROMPT_V2,
  SYSTEM_PROMPT_V3,
  SYSTEM_PROMPT_V3T,
  SYSTEM_PROMPT_V3_1T,
  SYSTEM_PROMPT_V3_2T,
  TIME_TOOL_PROMPT_V2,
  TOOL_SCHEMA_VERSION_V1,
  TOOL_SCHEMA_VERSION_V2,
  TOOL_SCHEMA_VERSION_V3,
  TOOL_SCHEMA_VERSION_V4,
  VOICE_TOOLS,
  VOICE_TOOLS_V1,
  VOICE_TOOLS_V2,
  VOICE_TOOLS_V3,
  VOICE_TOOLS_V4,
  buildSystemPromptWithTime,
  formatCurrentLocalTimeLine,
  formatKeyAlias,
  getProviderKeyEnvVar,
  loadApiKeysConfig,
  loadModelsFile,
  loadSpikeConfig,
  loadTask3dEnvConfig,
  parseDotEnv,
  parseGeminiKeyAlias,
  parseGeminiThinkingLevel,
  parseGroqKeyAlias,
  parseRequiredGeminiLimits,
  parseTask3dModelFilter,
  resolveProviderApiKey,
  type ModelsFileConfig,
} from "./config.js";
import {
  BASE_SYSTEM_PROMPT_V3 as RUNTIME_BASE_SYSTEM_PROMPT_V3,
  PROMPT_VERSION as RUNTIME_PROMPT_VERSION,
} from "../../apps/server/src/pipeline/prompt.js";

const NULL_MODELS: ModelsFileConfig = {
  groqFast: null,
  groqReliable: null,
  GROQ_MODEL_NOREASON: null,
  gemini: null,
};

const POPULATED_MODELS: ModelsFileConfig = {
  groqFast: "file-fast-model",
  groqReliable: "file-reliable-model",
  GROQ_MODEL_NOREASON: "file-noreason-model",
  gemini: "file-gemini-model",
};

describe("config", () => {
  it("defines a short plain-text voice system prompt with a version", () => {
    expect(PROMPT_VERSION.length).toBeGreaterThan(0);
    expect(SYSTEM_PROMPT).not.toMatch(/[#*`]|^\s*[-1]\./m);
    const sentences = SYSTEM_PROMPT.split(/[.!?]+/).filter((s) => s.trim().length > 0);
    expect(sentences.length).toBeGreaterThanOrEqual(1);
    expect(sentences.length).toBeLessThanOrEqual(2);
    expect(VOICE_TOOLS.map((t) => t.function.name)).toEqual([
      "get_order_status",
      "get_current_time",
    ]);
  });

  it("keeps voice-v1 and defines voice-v2 prompt and tool schema profiles", () => {
    expect(PROMPT_PROFILES["voice-v1"]).toEqual({
      promptVersion: PROMPT_VERSION_V1,
      toolSchemaVersion: TOOL_SCHEMA_VERSION_V1,
      systemPrompt: SYSTEM_PROMPT_V1,
      tools: VOICE_TOOLS_V1,
    });
    expect(PROMPT_PROFILES["voice-v2"]).toEqual({
      promptVersion: PROMPT_VERSION_V2,
      toolSchemaVersion: TOOL_SCHEMA_VERSION_V3,
      systemPrompt: SYSTEM_PROMPT_V2,
      tools: VOICE_TOOLS_V3,
    });
    expect(SYSTEM_PROMPT_V2.startsWith(SYSTEM_PROMPT_V1)).toBe(true);
    expect(SYSTEM_PROMPT_V2).toContain("Never ask for a timezone");
    expect(SYSTEM_PROMPT_V2).toContain(
      "Never say you are checking something unless you call the tool in the same reply.",
    );
    expect(TOOL_SCHEMA_VERSION_V2).toBe("tools-v2");
    expect(VOICE_TOOLS_V2[1]?.function.description).toContain("Asia/Kolkata");
    expect(VOICE_TOOLS_V3[1]?.function).toEqual({
      name: "get_current_time",
      description: "Call whenever the user asks for the current time or date.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    });
    expect(DEFAULT_SESSION_TIMEZONE).toBe("Asia/Kolkata");
    expect(VOICE_TOOLS_V1[1]?.function.description).toBe(
      "Get the current time, optionally for a given IANA timezone.",
    );
    expect(TIME_TOOL_PROMPT_V2).toBe("Thanks, what time is it right now?");
    expect(NEAR_MISS_TIME_PROMPT).toBe("What's a good time of day to call customer support?");
    expect(NEAR_MISS_SHIPPING_PROMPT).toBe("How long does shipping usually take?");
  });

  it("defines voice-v3 by appending the spoken style, time/date, and orders rules to SYSTEM_PROMPT_V2", () => {
    expect(PROMPT_PROFILES["voice-v3"]).toEqual({
      promptVersion: PROMPT_VERSION_V3,
      toolSchemaVersion: TOOL_SCHEMA_VERSION_V3,
      systemPrompt: SYSTEM_PROMPT_V3,
      tools: VOICE_TOOLS_V3,
    });
    expect(SYSTEM_PROMPT_V3.startsWith(SYSTEM_PROMPT_V2)).toBe(true);
    expect(SYSTEM_PROMPT_V3).toContain(
      "Speaking style: Your replies are spoken aloud. Use short, natural sentences and contractions, like a friendly person on a phone call. Do not use lists, markdown, emojis, or symbols. Keep most replies to one or two sentences.",
    );
    expect(SYSTEM_PROMPT_V3).toContain(
      "Time and date: You do not know the current time or date. When the user asks about the time, the date, or the day, always call get_current_time. Never say a time or a date that did not come from get_current_time in the current turn.",
    );
    expect(SYSTEM_PROMPT_V3).toContain(
      "Orders: When the user asks about an order, call get_order_status for that order every time, even if you already checked it earlier in the call. Never say that you checked an order unless you called get_order_status in the current turn.",
    );
  });

  it("defines SYSTEM_PROMPT_V3T, VOICE_TOOLS_V4, and the local time-line builder (R2/R3)", () => {
    expect(TOOL_SCHEMA_VERSION_V4).toBe("tools-v4");
    expect(VOICE_TOOLS_V4).toHaveLength(1);
    expect(VOICE_TOOLS_V4[0]?.function.name).toBe("get_order_status");

    expect(SYSTEM_PROMPT_V3T.startsWith(SYSTEM_PROMPT_V2)).toBe(true);
    expect(SYSTEM_PROMPT_V3T).toContain(
      "Speaking style: Your replies are spoken aloud. Use short, natural sentences and contractions, like a friendly person on a phone call. Do not use lists, markdown, emojis, or symbols. Keep most replies to one or two sentences.",
    );
    expect(SYSTEM_PROMPT_V3T).toContain(
      "Time and date: The current local time is given at the end of these instructions. Use it for questions about the time, the date, or the day. Do not guess a time or a date.",
    );
    expect(SYSTEM_PROMPT_V3T).toContain(
      "Orders: When the user asks about an order, call get_order_status for that order every time, even if you already checked it earlier in the call. Never say that you checked an order unless you called get_order_status in the current turn.",
    );
    expect(SYSTEM_PROMPT_V3T).not.toContain("get_current_time");

    const winterUtcMs = Date.UTC(2026, 11, 3, 9, 45, 0); // 2026-12-03T09:45:00Z
    expect(formatCurrentLocalTimeLine("Asia/Kolkata", () => winterUtcMs)).toBe(
      "Current local time: Thursday, 3 December 2026, 3:15 PM (Asia/Kolkata).",
    );
    expect(formatCurrentLocalTimeLine("America/New_York", () => winterUtcMs)).toBe(
      "Current local time: Thursday, 3 December 2026, 4:45 AM (America/New_York).",
    );
    const summerUtcMs = Date.UTC(2026, 6, 15, 16, 5, 0); // 2026-07-15T16:05:00Z (EDT = UTC-4)
    expect(formatCurrentLocalTimeLine("America/New_York", () => summerUtcMs)).toBe(
      "Current local time: Wednesday, 15 July 2026, 12:05 PM (America/New_York).",
    );
    expect(formatCurrentLocalTimeLine("Invalid/Zone", () => winterUtcMs)).toBe(
      "Current local time: Thursday, 3 December 2026, 9:45 AM (UTC).",
    );

    const built = buildSystemPromptWithTime(SYSTEM_PROMPT_V3T, "Asia/Kolkata", () => winterUtcMs);
    expect(built.startsWith(SYSTEM_PROMPT_V3T)).toBe(true);
    expect(
      built.endsWith("Current local time: Thursday, 3 December 2026, 3:15 PM (Asia/Kolkata)."),
    ).toBe(true);

    const builtWithIds = buildSystemPromptWithTime(
      SYSTEM_PROMPT_V3_1T,
      "Asia/Kolkata",
      () => winterUtcMs,
      ["1042"],
    );
    expect(PROMPT_VERSION_V3_1).toBe("voice-v3.1");
    expect(SYSTEM_PROMPT_V3_1T).toContain("Speaking style:");
    expect(SYSTEM_PROMPT_V3_1T).toContain(
      'Personality: You are warm, upbeat and a little playful, like a friendly support agent who enjoys helping. Start most replies with a very short reaction of two to four words, for example "Good news!", "Sure thing.", or "Got it.", then give the answer. Vary your wording, and do not repeat the same sentence shape twice in a row.',
    );
    expect(builtWithIds.endsWith("Current local time: Thursday, 3 December 2026, 3:15 PM (Asia/Kolkata).\nOrder numbers mentioned in this call: 1042.")).toBe(true);
  });

  it("keeps the spike voice-v3.3 text equal to the runtime base prompt (G23)", () => {
    expect(SYSTEM_PROMPT_V3_3T).toBe(RUNTIME_BASE_SYSTEM_PROMPT_V3);
    expect(RUNTIME_PROMPT_VERSION).toBe(PROMPT_VERSION_V3_3);
  });

  it("defines voice-v3.2 as voice-v3.1 with only the Orders paragraph replaced (G23 draft)", () => {
    expect(PROMPT_VERSION_V3_2).toBe("voice-v3.2");
    const ordersV31 = SYSTEM_PROMPT_V3_1T.slice(SYSTEM_PROMPT_V3_1T.indexOf("Orders:"));
    expect(SYSTEM_PROMPT_V3_2T).toBe(
      SYSTEM_PROMPT_V3_1T.replace(ordersV31, ORDERS_PARAGRAPH_V3_2),
    );
    expect(ORDERS_PARAGRAPH_V3_2).toContain(
      "If it is not clear which order the user means, ask which order they mean.",
    );
    expect(ORDERS_PARAGRAPH_V3_2).toContain(
      "Never say that you need to check, will check, are checking, or checked an order unless you call get_order_status in the current turn.",
    );
    expect(ORDERS_PARAGRAPH_V3_2).toContain('for example "Let me check that."');
  });

  it("defines voice-v3.3 as voice-v3.1 with only the Orders paragraph replaced by the S1 text", () => {
    expect(PROMPT_VERSION_V3_3).toBe("voice-v3.3");
    expect(ORDERS_PARAGRAPH_V3_3).toBe(
      "Orders: When the user asks about an order for the first time, or asks you to check it again or for an update, call get_order_status. If an earlier reply in this call already gave the answer, you may answer from it. Do not say that you need to check, will check, or are checking an order. Either call get_order_status, answer, or ask which order the user means.",
    );
    const ordersV31 = SYSTEM_PROMPT_V3_1T.slice(SYSTEM_PROMPT_V3_1T.indexOf("Orders:"));
    expect(SYSTEM_PROMPT_V3_3T).toBe(SYSTEM_PROMPT_V3_1T.replace(ordersV31, ORDERS_PARAGRAPH_V3_3));
    expect(SYSTEM_PROMPT_V3_3T.slice(0, SYSTEM_PROMPT_V3_3T.indexOf("Orders:"))).toBe(
      SYSTEM_PROMPT_V3_1T.slice(0, SYSTEM_PROMPT_V3_1T.indexOf("Orders:")),
    );
  });

  it("loads valid models.json schema from disk", () => {
    const models = loadModelsFile(DEFAULT_MODELS_PATH);
    expect(Object.keys(models).sort()).toEqual([
      "GROQ_MODEL_NOREASON",
      "gemini",
      "groqFast",
      "groqReliable",
    ]);
  });

  it("requires GROQ_API_KEY and both Groq model IDs when models.json has nulls", () => {
    expect(() => loadSpikeConfig({}, NULL_MODELS)).toThrow();
    expect(() =>
      loadSpikeConfig(
        {
          GROQ_API_KEY: "gsk_test",
          GROQ_MODEL_FAST: "fast-model",
        },
        NULL_MODELS,
      ),
    ).toThrow(/GROQ_MODEL_RELIABLE/);

    const cfg = loadSpikeConfig(
      {
        GROQ_API_KEY: "gsk_test",
        GROQ_MODEL_FAST: "model-fast-id",
        GROQ_MODEL_RELIABLE: "model-reliable-id",
      },
      NULL_MODELS,
    );
    expect(cfg).toEqual({
      groqApiKey: "gsk_test",
      groqKeyAlias: "groq:1",
      groqModelFast: "model-fast-id",
      groqModelReliable: "model-reliable-id",
      sessionTimezone: "Asia/Kolkata",
    });
  });

  it("uses models.json values as defaults and lets non-empty env vars override them", () => {
    const fromFile = loadSpikeConfig(
      {
        GROQ_API_KEY: "gsk_test",
        GEMINI_API_KEY: "AIza_test",
      },
      POPULATED_MODELS,
    );
    expect(fromFile).toEqual({
      groqApiKey: "gsk_test",
      groqKeyAlias: "groq:1",
      groqModelFast: "file-fast-model",
      groqModelReliable: "file-reliable-model",
      groqModelNoReason: "file-noreason-model",
      geminiApiKey: "AIza_test",
      geminiKeyAlias: "gemini:1",
      geminiModel: "file-gemini-model",
      sessionTimezone: "Asia/Kolkata",
    });

    const overridden = loadSpikeConfig(
      {
        GROQ_API_KEY: "gsk_test",
        GROQ_MODEL_FAST: "env-fast-model",
        GROQ_MODEL_RELIABLE: "   ",
        GROQ_MODEL_NOREASON: "env-noreason-model",
        GROQ_NOREASON_REASONING_EFFORT: "none",
        GEMINI_API_KEY: "AIza_test",
        GEMINI_MODEL: "env-gemini-model",
        SESSION_TIMEZONE: "America/New_York",
      },
      POPULATED_MODELS,
    );
    expect(overridden.groqModelFast).toBe("env-fast-model");
    expect(overridden.groqModelReliable).toBe("file-reliable-model");
    expect(overridden.groqModelNoReason).toBe("env-noreason-model");
    expect(overridden.groqNoReasonReasoningEffort).toBe("none");
    expect(overridden.geminiModel).toBe("env-gemini-model");
    expect(overridden.sessionTimezone).toBe("America/New_York");
  });

  it("requires GEMINI_MODEL when GEMINI_API_KEY is present and models.json gemini is null", () => {
    expect(() =>
      loadSpikeConfig(
        {
          GROQ_API_KEY: "gsk_test",
          GROQ_MODEL_FAST: "model-fast-id",
          GROQ_MODEL_RELIABLE: "model-reliable-id",
          GEMINI_API_KEY: "AIza_test",
        },
        NULL_MODELS,
      ),
    ).toThrow(/GEMINI_MODEL/);

    const cfg = loadSpikeConfig(
      {
        GROQ_API_KEY: "gsk_test",
        GROQ_MODEL_FAST: "model-fast-id",
        GROQ_MODEL_RELIABLE: "model-reliable-id",
        GEMINI_API_KEY: "AIza_test",
        GEMINI_MODEL: "gemini-model-id",
        GEMINI_REASONING_EFFORT: "minimal",
      },
      NULL_MODELS,
    );
    expect(cfg.geminiModel).toBe("gemini-model-id");
    expect(cfg.geminiReasoningEffort).toBe("minimal");
  });

  it("loads API keys without requiring model IDs for --list-models", () => {
    expect(() => loadApiKeysConfig({})).toThrow(/GROQ_API_KEY/);
    expect(loadApiKeysConfig({ GROQ_API_KEY: "gsk_test" })).toEqual({
      groqApiKey: "gsk_test",
      groqKeyAlias: "groq:1",
    });
    expect(
      loadApiKeysConfig({ GROQ_API_KEY: "gsk_test", GEMINI_API_KEY: "AIza_test" }),
    ).toEqual({
      groqApiKey: "gsk_test",
      groqKeyAlias: "groq:1",
      geminiApiKey: "AIza_test",
      geminiKeyAlias: "gemini:1",
    });
  });

  it("parses .env lines cleanly", () => {
    expect(
      parseDotEnv('# comment\nGROQ_API_KEY="gsk_123"\nGROQ_MODEL_FAST=fast\nEMPTY=\n'),
    ).toEqual({
      GROQ_API_KEY: "gsk_123",
      GROQ_MODEL_FAST: "fast",
      EMPTY: "",
    });
  });

  it("parses --models filter for Task 3d runs (excludes qwen_none from default, supports gemini_flash_lite)", () => {
    expect(parseTask3dModelFilter(["--task3d"])).toEqual([
      "qwen_low",
      "gpt_oss_120b_low",
      "gemini_flash_lite",
    ]);
    expect(parseTask3dModelFilter(["--task3d", "--models=120b"])).toEqual(["gpt_oss_120b_low"]);
    expect(parseTask3dModelFilter(["--task3d", "--models", "qwen"])).toEqual([
      "qwen_none",
      "qwen_low",
    ]);
    expect(parseTask3dModelFilter(["--models=qwen_low,gemini_flash_lite"])).toEqual([
      "qwen_low",
      "gemini_flash_lite",
    ]);
    expect(parseTask3dModelFilter(["--models=openai/gpt-oss-120b,qwen_none"])).toEqual([
      "qwen_none",
      "gpt_oss_120b_low",
    ]);
    expect(() => parseTask3dModelFilter(["--models=bogus"])).toThrow(/Unknown --models target/);
  });

  it("parses required --gemini-rpm, --gemini-tpm, and --gemini-rpd limits", () => {
    expect(
      parseRequiredGeminiLimits([
        "--gemini-rpm=10",
        "--gemini-tpm=250000",
        "--gemini-rpd=500",
      ]),
    ).toEqual({ rpm: 10, tpm: 250_000, rpd: 500 });

    expect(() =>
      parseRequiredGeminiLimits(["--gemini-rpm=10", "--gemini-tpm=250000"]),
    ).toThrow(/--gemini-rpd/);
    expect(() =>
      parseRequiredGeminiLimits(["--gemini-tpm=250000", "--gemini-rpd=500"]),
    ).toThrow(/--gemini-rpm/);
  });

  it("maps key aliases (--groq-key=1|2|3, --gemini-key=1|2|3|4) and defaults to 1", () => {
    expect(parseGroqKeyAlias(["--task3d"])).toBe(1);
    expect(parseGroqKeyAlias(["--task3d", "--groq-key=2"])).toBe(2);
    expect(parseGroqKeyAlias(["--task3d", "--groq-key", "3"])).toBe(3);
    expect(() => parseGroqKeyAlias(["--groq-key=4"])).toThrow(/Invalid --groq-key/);

    expect(parseGeminiKeyAlias(["--task3d"])).toBe(1);
    expect(parseGeminiKeyAlias(["--task3d", "--gemini-key=4"])).toBe(4);
    expect(parseGeminiKeyAlias(["--task3d", "--gemini-key", "2"])).toBe(2);
    expect(() => parseGeminiKeyAlias(["--gemini-key=5"])).toThrow(/Invalid --gemini-key/);

    expect(getProviderKeyEnvVar("groq", 1)).toBe("GROQ_API_KEY");
    expect(getProviderKeyEnvVar("groq", 2)).toBe("GROQ_API_KEY_2");
    expect(getProviderKeyEnvVar("groq", 3)).toBe("GROQ_API_KEY_3");
    expect(getProviderKeyEnvVar("gemini", 1)).toBe("GEMINI_API_KEY");
    expect(getProviderKeyEnvVar("gemini", 2)).toBe("GEMINI_API_KEY_2");
    expect(getProviderKeyEnvVar("gemini", 4)).toBe("GEMINI_API_KEY_4");
    expect(formatKeyAlias("groq", 2)).toBe("groq:2");
    expect(formatKeyAlias("gemini", 3)).toBe("gemini:3");

    expect(resolveProviderApiKey({ GROQ_API_KEY_2: "gsk_2" }, "groq", 2)).toBe("gsk_2");
    expect(resolveProviderApiKey({ GEMINI_API_KEY_3: "AIza_3" }, "gemini", 3)).toBe("AIza_3");
  });

  it("throws MissingApiKeyEnvError with only the variable name when a key alias is missing", () => {
    let caught: unknown = null;
    try {
      resolveProviderApiKey({ GROQ_API_KEY: "gsk_1" }, "groq", 2);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MissingApiKeyEnvError);
    expect((caught as Error).message).toBe("GROQ_API_KEY_2");

    let caughtGemini: unknown = null;
    try {
      loadTask3dEnvConfig(
        { GEMINI_API_KEY: "AIza_1", GEMINI_API_KEY_2: "   " },
        { needGroq: false, needGemini: true, groqAlias: 1, geminiAlias: 2 },
        POPULATED_MODELS,
      );
    } catch (err) {
      caughtGemini = err;
    }
    expect(caughtGemini).toBeInstanceOf(MissingApiKeyEnvError);
    expect((caughtGemini as Error).message).toBe("GEMINI_API_KEY_2");

    // Does not require GROQ_API_KEY when only Gemini is selected.
    const gemOnly = loadTask3dEnvConfig(
      { GEMINI_API_KEY_2: "AIza_2" },
      { needGroq: false, needGemini: true, groqAlias: 1, geminiAlias: 2 },
      POPULATED_MODELS,
    );
    expect(gemOnly.geminiApiKey).toBe("AIza_2");
    expect(gemOnly.geminiKeyAlias).toBe("gemini:2");
  });

  it("parses --gemini-thinking=<minimal|low> with default minimal", () => {
    expect(parseGeminiThinkingLevel(["--task3d"])).toBe("minimal");
    expect(parseGeminiThinkingLevel(["--gemini-thinking=minimal"])).toBe("minimal");
    expect(parseGeminiThinkingLevel(["--gemini-thinking=low"])).toBe("low");
    expect(parseGeminiThinkingLevel(["--gemini-thinking", "low"])).toBe("low");
    expect(() => parseGeminiThinkingLevel(["--gemini-thinking=high"])).toThrow(
      /Invalid --gemini-thinking/,
    );
  });
});
