// Locked test of the verifier (run 20261227-0135-promptfix, subtask S3). Do not change it.
// The request profile of each prompt version, and the parse of PROMPT_VERSION.
import { describe, expect, it } from "vitest";
import { selectSystemPrompt } from "../pipeline/prompt.js";
import { DEFAULT_HISTORY_TOKEN_CAP } from "../runtime/turn-store.js";
import { toolDefinitionsFor, toolSchemaVersionOf } from "../tools/registry.js";
import {
  DEFAULT_SERVER_PROMPT_VERSION,
  helpSearchDefaultFor,
  HISTORY_TOKEN_CAP_V4,
  parsePromptVersion,
  resolvePromptProfile,
} from "./prompt-profile.js";

const COMBINATIONS = [
  { helpSearch: false, actionTool: false },
  { helpSearch: true, actionTool: false },
  { helpSearch: false, actionTool: true },
  { helpSearch: true, actionTool: true },
] as const;

describe("prompt profile", () => {
  it("has the constants", () => {
    expect(DEFAULT_SERVER_PROMPT_VERSION).toBe("voice-v4");
    expect(HISTORY_TOKEN_CAP_V4).toBe(600);
    expect(DEFAULT_HISTORY_TOKEN_CAP).toBe(1500);
  });

  it("resolves voice-v3.3 to the request settings of base 8c2aec2", () => {
    for (const tools of COMBINATIONS) {
      const profile = resolvePromptProfile("voice-v3.3", tools);
      const selection = selectSystemPrompt(tools);
      const definitions = toolDefinitionsFor(tools);
      expect(profile.version).toBe("voice-v3.3");
      expect(profile.systemPrompt).toBe(selection.systemPrompt);
      expect(profile.promptVersion).toBe(selection.promptVersion);
      expect(profile.toolsVersion).toBe("tools-v4");
      expect(profile.toolDefinitions).toBe(definitions);
      expect(profile.toolSchemaVersion).toBe(toolSchemaVersionOf(definitions));
      expect(profile.contextPlacement).toBe("system_end");
      expect(profile.historyTokenCap).toBe(1500);
    }
  });

  it("resolves voice-v4 to the new prompt, tools-v5, the context lines before the user message and the cap 600", () => {
    for (const tools of COMBINATIONS) {
      const profile = resolvePromptProfile("voice-v4", tools);
      const selection = selectSystemPrompt({ ...tools, version: "voice-v4" });
      const definitions = toolDefinitionsFor({ ...tools, version: "tools-v5" });
      expect(profile.version).toBe("voice-v4");
      expect(profile.systemPrompt).toBe(selection.systemPrompt);
      expect(profile.promptVersion).toBe(selection.promptVersion);
      expect(profile.promptVersion.startsWith("voice-v4")).toBe(true);
      expect(profile.toolsVersion).toBe("tools-v5");
      expect(profile.toolDefinitions).toBe(definitions);
      expect(profile.toolSchemaVersion).toBe(toolSchemaVersionOf(definitions));
      expect(profile.toolSchemaVersion.startsWith("tools-v5")).toBe(true);
      expect(profile.contextPlacement).toBe("before_user");
      expect(profile.historyTokenCap).toBe(600);
    }
  });

  it("gives the help search default of each version", () => {
    expect(helpSearchDefaultFor("voice-v3.3")).toBe(false);
    expect(helpSearchDefaultFor("voice-v4")).toBe(true);
  });

  it("parses PROMPT_VERSION", () => {
    expect(parsePromptVersion({})).toBe("voice-v4");
    expect(parsePromptVersion({ PROMPT_VERSION: "" })).toBe("voice-v4");
    expect(parsePromptVersion({ PROMPT_VERSION: "  " })).toBe("voice-v4");
    expect(parsePromptVersion({ PROMPT_VERSION: " voice-v3.3 " })).toBe("voice-v3.3");
    expect(parsePromptVersion({ PROMPT_VERSION: "voice-v4" })).toBe("voice-v4");
    for (const value of ["voice-v5", "Voice-v4", "v4"]) {
      expect(() => parsePromptVersion({ PROMPT_VERSION: value })).toThrow(Error);
      expect(() => parsePromptVersion({ PROMPT_VERSION: value })).toThrow(/PROMPT_VERSION/);
    }
  });
});
