import { describe, expect, it } from "vitest";
import { resolveToolProfile } from "../runner/tool-profile.js";
import { STUDENT_PROMPT_MAX_CHARS, STUDENT_SYSTEM_PROMPT, studentSystemPrompt, systemPromptChars } from "./student-prompt.js";

describe("the student prompt", () => {
  it("has a maximum of 800 characters and is ASCII", () => {
    expect(STUDENT_PROMPT_MAX_CHARS).toBe(800);
    expect(systemPromptChars(STUDENT_SYSTEM_PROMPT)).toBeLessThanOrEqual(STUDENT_PROMPT_MAX_CHARS);
    expect(STUDENT_SYSTEM_PROMPT).toMatch(/^[\n\x20-\x7e]+$/);
  });

  it("is less than one half of the full voice-v4 prompt", () => {
    const full = resolveToolProfile({ helpSearch: true, actionTool: true }, "voice-v4").systemPrompt;
    expect(systemPromptChars(STUDENT_SYSTEM_PROMPT)).toBeLessThan(systemPromptChars(full) / 2);
  });

  it("keeps the safety rules", () => {
    expect(STUDENT_SYSTEM_PROMPT).toContain("Never invent order data or a policy.");
    expect(STUDENT_SYSTEM_PROMPT).toContain(
      "Call cancel_order only if your last reply asked this and the user said yes.",
    );
    expect(STUDENT_SYSTEM_PROMPT).toContain("only when the tool result says so");
  });

  it("does not name an optional tool that the session does not have", () => {
    const prompt = studentSystemPrompt({ helpSearch: false, actionTool: false });
    expect(prompt).toContain("get_order_status");
    expect(prompt).not.toMatch(/search_help|cancel_order/);
    expect(studentSystemPrompt({ helpSearch: true, actionTool: false })).not.toContain("cancel_order");
  });

  it("names each tool of the voice-v4 profile", () => {
    for (const { name } of resolveToolProfile({ helpSearch: true, actionTool: true }, "voice-v4").toolDefinitions) {
      expect(STUDENT_SYSTEM_PROMPT).toContain(name);
    }
  });
});
