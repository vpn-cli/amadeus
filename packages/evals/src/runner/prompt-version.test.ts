// Locked test of the verifier (run 20261227-0135-promptfix, subtask S5). Do not change it.
// The eval sessions use one prompt version (EVAL_PROMPT_VERSION), so the recordings stay valid.
import { createHash } from "node:crypto";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { BASE_SYSTEM_PROMPT_V3, BASE_SYSTEM_PROMPT_V4 } from "@amadeus/server/src/pipeline/prompt.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { describe, expect, it } from "vitest";
import type { Scenario } from "../scenario.js";
import { EVAL_PROMPT_VERSION } from "./prompt-version.js";
import { runScenario } from "./run-scenario.js";
import { resolveToolProfile } from "./tool-profile.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const SINGLE_MODEL_CONFIG = { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 1) };

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

function scriptedLlm(responses: readonly ScriptedLlmResponse[]): FakeLlmAdapter {
  return new FakeLlmAdapter({ scheduler: NO_TIMER, defaultLatencyMs: 0, responses });
}

const SCENARIO: Scenario = {
  version: 1,
  id: "prompt-version-test",
  title: "Prompt version test",
  tags: ["test"],
  turns: [{ user: "Hello there.", checks: [{ type: "no_markdown" }] }],
};

describe("EVAL_PROMPT_VERSION", () => {
  it("is voice-v3.3", () => {
    expect(EVAL_PROMPT_VERSION).toBe("voice-v3.3");
  });

  it("gives the session settings of base 8c2aec2 by default", () => {
    const profile = resolveToolProfile({ helpSearch: false, actionTool: false });
    expect(sha256(profile.systemPrompt)).toBe("f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b");
    expect(profile.promptVersionName).toBe("voice-v3.3");
    expect(profile.toolsVersion).toBe("tools-v4");
    expect(profile.contextPlacement).toBe("system_end");
    expect(profile.historyTokenCap).toBe(1500);
  });

  it("keeps the voice-v3.3 request layout in runScenario by default", async () => {
    const llm = scriptedLlm([{ kind: "reply", text: "Hi, how can I help?" }]);
    await runScenario(SCENARIO, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG });
    const messages = llm.recordedCalls[0]!.messages;
    expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(messages[0]!.content!.startsWith(`${BASE_SYSTEM_PROMPT_V3}\n\nCurrent local time:`)).toBe(true);
  });

  it("uses the voice-v4 request layout in runScenario with promptVersion voice-v4", async () => {
    const llm = scriptedLlm([{ kind: "reply", text: "Hi, how can I help?" }]);
    await runScenario(SCENARIO, { llmAdapters: [llm], config: SINGLE_MODEL_CONFIG, promptVersion: "voice-v4" });
    const messages = llm.recordedCalls[0]!.messages;
    expect(messages.map((m) => m.role)).toEqual(["system", "system", "user"]);
    expect(messages[0]!.content).toBe(BASE_SYSTEM_PROMPT_V4);
    expect(messages[1]!.content!.startsWith("Current local time:")).toBe(true);
    expect(messages[2]).toEqual({ role: "user", content: "Hello there." });
  });
});
