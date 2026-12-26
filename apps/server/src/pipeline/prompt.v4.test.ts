// Locked test of the verifier (run 20261227-0135-promptfix, subtask S3). Do not change it.
// The prompt voice-v4: shorter, the reaction rule of live call 3, and voice-v3.3 stays byte-identical.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isShortReaction, REACTION_MAX_WORDS } from "./pretool-lead-in.js";
import {
  ACTION_TOOL_PROMPT_PARAGRAPH_V4,
  ACTION_TOOL_PROMPT_VERSION_V4,
  BASE_SYSTEM_PROMPT_V4,
  buildContextLines,
  buildSystemPromptWithTime,
  HELP_ACTION_PROMPT_VERSION_V4,
  HELP_SEARCH_PROMPT_PARAGRAPH_V4,
  HELP_SEARCH_PROMPT_VERSION_V4,
  PROMPT_VERSION_NAMES,
  PROMPT_VERSION_V4,
  selectSystemPrompt,
  VOICE_V4_REACTION_EXAMPLES,
} from "./prompt.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

// SHA-256 of the voice-v3.3 prompts of base 8c2aec2 (both tools off, and both tools on).
const V33_OFF_SHA = "f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b";
const V33_ON_SHA = "8aa3fa067789dd6f9198d9c2a741c9b7da87e31f64b7ef6168728d3a156a5ff2";

const WALL = Date.parse("2026-01-15T10:00:00+05:30");

describe("prompt voice-v4", () => {
  it("has the version names", () => {
    expect(PROMPT_VERSION_V4).toBe("voice-v4");
    expect(HELP_SEARCH_PROMPT_VERSION_V4).toBe("voice-v4+help-v2");
    expect(ACTION_TOOL_PROMPT_VERSION_V4).toBe("voice-v4+action-v2");
    expect(HELP_ACTION_PROMPT_VERSION_V4).toBe("voice-v4+help-v2+action-v2");
    expect(PROMPT_VERSION_NAMES).toEqual(["voice-v3.3", "voice-v4"]);
    expect(VOICE_V4_REACTION_EXAMPLES).toEqual(["Good news!", "Done.", "Sorry about that."]);
  });

  it("is shorter than voice-v3.3 (base: 1517, 321, 519 and 2361 characters)", () => {
    expect(BASE_SYSTEM_PROMPT_V4.length).toBeLessThanOrEqual(1100);
    expect(HELP_SEARCH_PROMPT_PARAGRAPH_V4.length).toBeLessThanOrEqual(280);
    expect(ACTION_TOOL_PROMPT_PARAGRAPH_V4.length).toBeLessThanOrEqual(450);
    expect(selectSystemPrompt({ helpSearch: true, actionTool: true, version: "voice-v4" }).systemPrompt.length).toBeLessThanOrEqual(1800);
  });

  it("has the reaction rule of live call 3 and keeps the rules of voice-v3.3", () => {
    for (const re of [/start most replies/i, /sure thing/i, /got it/i, /end of these instructions/i, /current local time:/i]) {
      expect(BASE_SYSTEM_PROMPT_V4).not.toMatch(re);
    }
    for (const re of [/good news/i, /apolog/i, /question/i, /refus/i, /(do not|don't) know/i, /get_order_status/, /timezone/i, /markdown/i]) {
      expect(BASE_SYSTEM_PROMPT_V4).toMatch(re);
    }
    for (const example of VOICE_V4_REACTION_EXAMPLES) {
      expect(BASE_SYSTEM_PROMPT_V4).toContain(example);
      expect(isShortReaction(example)).toBe(true);
    }
  });

  it("gives at most REACTION_MAX_WORDS words in each quoted example of a reaction paragraph", () => {
    const paragraphs = BASE_SYSTEM_PROMPT_V4.split(/\n\s*\n/).filter((p) => /reaction/i.test(p));
    expect(paragraphs.length).toBeGreaterThanOrEqual(1);
    const examples = paragraphs.flatMap((p) => [...p.matchAll(/"([^"]+)"|\u201c([^\u201d]+)\u201d/g)].map((m) => m[1] ?? m[2] ?? ""));
    expect(examples.length).toBeGreaterThanOrEqual(1);
    for (const example of examples) {
      expect(example.split(/\s+/).filter((w) => w.length > 0).length).toBeLessThanOrEqual(REACTION_MAX_WORDS);
    }
  });

  it("has the help and action paragraphs", () => {
    expect(HELP_SEARCH_PROMPT_PARAGRAPH_V4).toMatch(/search_help/);
    expect(HELP_SEARCH_PROMPT_PARAGRAPH_V4).toMatch(/invent/i);
    expect(ACTION_TOOL_PROMPT_PARAGRAPH_V4).toMatch(/cancel_order/);
    expect(ACTION_TOOL_PROMPT_PARAGRAPH_V4).toContain('"You want to cancel order <order ID>. Say yes to confirm."');
  });

  it("selects the voice-v4 prompt and label for each tool combination", () => {
    const cases = [
      { helpSearch: false, actionTool: false, text: BASE_SYSTEM_PROMPT_V4, label: "voice-v4" },
      { helpSearch: true, actionTool: false, text: `${BASE_SYSTEM_PROMPT_V4}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH_V4}`, label: "voice-v4+help-v2" },
      { helpSearch: false, actionTool: true, text: `${BASE_SYSTEM_PROMPT_V4}\n\n${ACTION_TOOL_PROMPT_PARAGRAPH_V4}`, label: "voice-v4+action-v2" },
      {
        helpSearch: true,
        actionTool: true,
        text: `${BASE_SYSTEM_PROMPT_V4}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH_V4}\n\n${ACTION_TOOL_PROMPT_PARAGRAPH_V4}`,
        label: "voice-v4+help-v2+action-v2",
      },
    ];
    for (const c of cases) {
      const selection = selectSystemPrompt({ helpSearch: c.helpSearch, actionTool: c.actionTool, version: "voice-v4" });
      expect(selection.systemPrompt).toBe(c.text);
      expect(selection.promptVersion).toBe(c.label);
    }
  });

  it("keeps voice-v3.3 byte-identical to base 8c2aec2, with no version and with version voice-v3.3", () => {
    const off = selectSystemPrompt({ helpSearch: false });
    const offV33 = selectSystemPrompt({ helpSearch: false, version: "voice-v3.3" });
    expect(sha256(off.systemPrompt)).toBe(V33_OFF_SHA);
    expect(sha256(offV33.systemPrompt)).toBe(V33_OFF_SHA);
    expect(off.promptVersion).toBe("voice-v3.3");
    expect(offV33.promptVersion).toBe("voice-v3.3");
    const on = selectSystemPrompt({ helpSearch: true, actionTool: true });
    const onV33 = selectSystemPrompt({ helpSearch: true, actionTool: true, version: "voice-v3.3" });
    expect(sha256(on.systemPrompt)).toBe(V33_ON_SHA);
    expect(sha256(onV33.systemPrompt)).toBe(V33_ON_SHA);
    expect(on.promptVersion).toBe("voice-v3.3+help-v1+action-v1");
    expect(onV33.promptVersion).toBe("voice-v3.3+help-v1+action-v1");
  });

  it("builds the context lines that buildSystemPromptWithTime appends", () => {
    for (const ids of [[], ["1042", "1089"]]) {
      const lines = buildContextLines("Asia/Kolkata", WALL, ids);
      expect(buildSystemPromptWithTime("BASE", "Asia/Kolkata", WALL, ids)).toBe(`BASE\n\n${lines}`);
      expect(lines.startsWith("Current local time: ")).toBe(true);
    }
    expect(buildContextLines("Asia/Kolkata", WALL, ["1042", "1089"])).toContain("1042, 1089");
    expect(buildContextLines("Asia/Kolkata", WALL)).toBe(buildContextLines("Asia/Kolkata", WALL, []));
  });
});
