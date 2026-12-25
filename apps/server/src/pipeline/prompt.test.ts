import { describe, expect, it } from "vitest";
import {
  BASE_SYSTEM_PROMPT_V3,
  HELP_SEARCH_PROMPT_PARAGRAPH,
  HELP_SEARCH_PROMPT_VERSION,
  PROMPT_VERSION,
  selectSystemPrompt,
  buildSystemPromptWithTime,
  formatCurrentLocalTimeLine,
  resolveValidTimeZone,
} from "./prompt.js";

describe("pipeline/prompt (G19/G20/G23 voice-v3.3)", () => {
  it("exports voice-v3.3 base prompt with Personality after Speaking style, R2 time/date rule and the G23 Orders paragraph", () => {
    expect(PROMPT_VERSION).toBe("voice-v3.3");
    expect(BASE_SYSTEM_PROMPT_V3).toContain(
      "Speaking style: Your replies are spoken aloud. Use short, natural sentences and contractions, like a friendly person on a phone call. Do not use lists, markdown, emojis, or symbols. Keep most replies to one or two sentences.",
    );
    expect(BASE_SYSTEM_PROMPT_V3).toContain(
      'Personality: You are warm, upbeat and a little playful, like a friendly support agent who enjoys helping. Start most replies with a very short reaction of two to four words, for example "Good news!", "Sure thing.", or "Got it.", then give the answer. Vary your wording, and do not repeat the same sentence shape twice in a row.',
    );
    expect(BASE_SYSTEM_PROMPT_V3.indexOf("Personality:")).toBeGreaterThan(
      BASE_SYSTEM_PROMPT_V3.indexOf("Speaking style:"),
    );
    expect(BASE_SYSTEM_PROMPT_V3.indexOf("Time and date:")).toBeGreaterThan(
      BASE_SYSTEM_PROMPT_V3.indexOf("Personality:"),
    );
    expect(BASE_SYSTEM_PROMPT_V3).toContain(
      "Time and date: The current local time is given at the end of these instructions. Use it for questions about the time, the date, or the day. Do not guess a time or a date.",
    );
    expect(BASE_SYSTEM_PROMPT_V3).toContain(
      "Orders: When the user asks about an order for the first time, or asks you to check it again or for an update, call get_order_status. If an earlier reply in this call already gave the answer, you may answer from it. Do not say that you need to check, will check, or are checking an order. Either call get_order_status, answer, or ask which order the user means.",
    );
    // G23: the Orders paragraph is the last paragraph, and the voice-v3.1 Orders text is gone.
    expect(BASE_SYSTEM_PROMPT_V3.split("\n\n")).toHaveLength(5);
    expect(BASE_SYSTEM_PROMPT_V3.split("\n\n").at(-1)!.startsWith("Orders:")).toBe(true);
    expect(BASE_SYSTEM_PROMPT_V3).not.toContain("call get_order_status for that order every time");
    expect(BASE_SYSTEM_PROMPT_V3).not.toContain("get_current_time");
  });

  it("formats Current local time line across Asia/Kolkata, DST America/New_York, and UTC on a fixed clock", () => {
    // 2026-12-03T09:45:00.000Z (winter: New York is EST = UTC-5)
    const winterMs = Date.UTC(2026, 11, 3, 9, 45, 0);
    expect(formatCurrentLocalTimeLine("Asia/Kolkata", winterMs)).toBe(
      "Current local time: Thursday, 3 December 2026, 3:15 PM (Asia/Kolkata).",
    );
    expect(formatCurrentLocalTimeLine("America/New_York", winterMs)).toBe(
      "Current local time: Thursday, 3 December 2026, 4:45 AM (America/New_York).",
    );
    expect(formatCurrentLocalTimeLine("UTC", winterMs)).toBe(
      "Current local time: Thursday, 3 December 2026, 9:45 AM (UTC).",
    );

    // 2026-07-15T16:05:00.000Z (summer DST: New York is EDT = UTC-4, Kolkata stays UTC+5:30)
    const summerMs = Date.UTC(2026, 6, 15, 16, 5, 0);
    expect(formatCurrentLocalTimeLine("Asia/Kolkata", summerMs)).toBe(
      "Current local time: Wednesday, 15 July 2026, 9:35 PM (Asia/Kolkata).",
    );
    expect(formatCurrentLocalTimeLine("America/New_York", summerMs)).toBe(
      "Current local time: Wednesday, 15 July 2026, 12:05 PM (America/New_York).",
    );
    expect(formatCurrentLocalTimeLine("UTC", summerMs)).toBe(
      "Current local time: Wednesday, 15 July 2026, 4:05 PM (UTC).",
    );
  });

  it("falls back to UTC for empty or invalid timezones and appends the line at the end of the system prompt", () => {
    const fixedMs = Date.UTC(2026, 11, 3, 0, 5, 0);
    expect(resolveValidTimeZone("")).toBe("UTC");
    expect(resolveValidTimeZone("Not/A_Zone")).toBe("UTC");
    expect(resolveValidTimeZone("  Asia/Kolkata  ")).toBe("Asia/Kolkata");

    expect(formatCurrentLocalTimeLine("Not/A_Zone", fixedMs)).toBe(
      "Current local time: Thursday, 3 December 2026, 12:05 AM (UTC).",
    );

    const prompt = buildSystemPromptWithTime(
      BASE_SYSTEM_PROMPT_V3,
      "Asia/Kolkata",
      fixedMs,
    );
    expect(prompt.startsWith(BASE_SYSTEM_PROMPT_V3)).toBe(true);
    expect(
      prompt.endsWith(
        "Current local time: Thursday, 3 December 2026, 5:35 AM (Asia/Kolkata).",
      ),
    ).toBe(true);
    expect(prompt).not.toContain("Order numbers mentioned in this call:");

    const promptWithIds = buildSystemPromptWithTime(
      BASE_SYSTEM_PROMPT_V3,
      "Asia/Kolkata",
      fixedMs,
      ["1042", "2099"],
    );
    expect(
      promptWithIds.endsWith(
        "Current local time: Thursday, 3 December 2026, 5:35 AM (Asia/Kolkata).\nOrder numbers mentioned in this call: 1042, 2099.",
      ),
    ).toBe(true);
  });
});

describe("pipeline/prompt selectSystemPrompt (help-v1)", () => {
  it("gives the base prompt and the base version with the help search off", () => {
    expect(selectSystemPrompt({ helpSearch: false })).toEqual({
      systemPrompt: BASE_SYSTEM_PROMPT_V3,
      promptVersion: PROMPT_VERSION,
    });
    expect(selectSystemPrompt({ helpSearch: false }).systemPrompt).toBe(BASE_SYSTEM_PROMPT_V3);
  });

  it("adds the help paragraph as the last of 6 paragraphs with the help search on", () => {
    const on = selectSystemPrompt({ helpSearch: true });
    expect(on.promptVersion).toBe(HELP_SEARCH_PROMPT_VERSION);
    expect(HELP_SEARCH_PROMPT_VERSION).toBe("voice-v3.3+help-v1");
    expect(on.systemPrompt).toBe(`${BASE_SYSTEM_PROMPT_V3}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH}`);
    const paragraphs = on.systemPrompt.split("\n\n");
    expect(paragraphs).toHaveLength(6);
    expect(paragraphs[5]).toBe(HELP_SEARCH_PROMPT_PARAGRAPH);
    expect(HELP_SEARCH_PROMPT_PARAGRAPH).toHaveLength(321);
    expect(HELP_SEARCH_PROMPT_PARAGRAPH).not.toContain("\n");
    expect(HELP_SEARCH_PROMPT_PARAGRAPH).toContain("call search_help");
  });

  it("puts the time line after the help paragraph", () => {
    const prompt = buildSystemPromptWithTime(
      selectSystemPrompt({ helpSearch: true }).systemPrompt,
      "UTC",
      Date.UTC(2026, 11, 3, 0, 5),
    );
    expect(prompt.startsWith(`${BASE_SYSTEM_PROMPT_V3}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH}\n\nCurrent local time:`)).toBe(true);
  });
});
