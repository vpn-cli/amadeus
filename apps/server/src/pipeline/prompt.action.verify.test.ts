import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ACTION_TOOL_PROMPT_PARAGRAPH,
  ACTION_TOOL_PROMPT_VERSION,
  BASE_SYSTEM_PROMPT_V3,
  HELP_ACTION_PROMPT_VERSION,
  HELP_SEARCH_PROMPT_PARAGRAPH,
  selectSystemPrompt,
} from "./prompt.js";

// Locked test of the verifier (run 20261225-0820-action, subtask S2). Do not change it.
// The texts and SHA-256 values come from out/plan-action-texts.json of the plan step.

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const PARAGRAPH =
  "Cancel an order: You can cancel an order with cancel_order. Before you call cancel_order, say the order ID again and ask the user to say yes, in this form: \"You want to cancel order <order ID>. Say yes to confirm.\" Call cancel_order only when your last reply asked this question for the same order ID and the user then said yes. If the user does not say yes, do not call cancel_order, and tell the user that the order is not cancelled. Say that an order is cancelled only when the tool result says that it is cancelled.";

describe("verify S2: the prompt paragraph of the action tool", () => {
  it("is the exact text of the plan, 1 line, 519 characters", () => {
    expect(ACTION_TOOL_PROMPT_PARAGRAPH).toBe(PARAGRAPH);
    expect(ACTION_TOOL_PROMPT_PARAGRAPH).toHaveLength(519);
    expect(ACTION_TOOL_PROMPT_PARAGRAPH).not.toMatch(/[\r\n]/);
    expect(sha256(ACTION_TOOL_PROMPT_PARAGRAPH)).toBe(
      "c1eb3dc2a2738331674fc941cdfd834c3ca336aa84a90c7468970d0345572ecc",
    );
    expect(ACTION_TOOL_PROMPT_VERSION).toBe("voice-v3.3+action-v1");
    expect(HELP_ACTION_PROMPT_VERSION).toBe("voice-v3.3+help-v1+action-v1");
  });
});

describe("verify S2: selectSystemPrompt with the action tool", () => {
  it("gives the 4 prompts with the lengths, SHA-256 values and versions of the plan", () => {
    const cases = [
      [{ helpSearch: false, actionTool: false }, 1517, "f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b", "voice-v3.3"],
      [{ helpSearch: true, actionTool: false }, 1840, "97982fefd31d4dca6ee8ff8567c9c3c652a7213118b4956ffcae641db6ed7470", "voice-v3.3+help-v1"],
      [{ helpSearch: false, actionTool: true }, 2038, "f27a68af036f9cfd7e7d3f3e9f00b3b48039dc975e2db3d778671bc51e1303b6", "voice-v3.3+action-v1"],
      [
        { helpSearch: true, actionTool: true },
        2361,
        "8aa3fa067789dd6f9198d9c2a741c9b7da87e31f64b7ef6168728d3a156a5ff2",
        "voice-v3.3+help-v1+action-v1",
      ],
    ] as const;
    for (const [options, length, hash, version] of cases) {
      const { systemPrompt, promptVersion } = selectSystemPrompt(options);
      expect(systemPrompt).toHaveLength(length);
      expect(sha256(systemPrompt)).toBe(hash);
      expect(promptVersion).toBe(version);
    }
  });

  it("joins the paragraphs with an empty line, help before action", () => {
    expect(selectSystemPrompt({ helpSearch: false, actionTool: true }).systemPrompt).toBe(
      `${BASE_SYSTEM_PROMPT_V3}\n\n${ACTION_TOOL_PROMPT_PARAGRAPH}`,
    );
    expect(selectSystemPrompt({ helpSearch: true, actionTool: true }).systemPrompt).toBe(
      `${BASE_SYSTEM_PROMPT_V3}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH}\n\n${ACTION_TOOL_PROMPT_PARAGRAPH}`,
    );
  });

  it("keeps the default and the help prompt of main when actionTool is false or not given", () => {
    expect(selectSystemPrompt({ helpSearch: false }).systemPrompt).toBe(BASE_SYSTEM_PROMPT_V3);
    expect(selectSystemPrompt({ helpSearch: false, actionTool: false }).systemPrompt).toBe(BASE_SYSTEM_PROMPT_V3);
    expect(selectSystemPrompt({ helpSearch: false }).promptVersion).toBe("voice-v3.3");
    expect(selectSystemPrompt({ helpSearch: true })).toEqual(selectSystemPrompt({ helpSearch: true, actionTool: false }));
    expect(selectSystemPrompt({ helpSearch: true }).systemPrompt).toBe(
      `${BASE_SYSTEM_PROMPT_V3}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH}`,
    );
  });
});
