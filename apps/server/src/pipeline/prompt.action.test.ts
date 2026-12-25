import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ACTION_TOOL_PROMPT_PARAGRAPH,
  ACTION_TOOL_PROMPT_VERSION,
  BASE_SYSTEM_PROMPT_V3,
  HELP_ACTION_PROMPT_VERSION,
  HELP_SEARCH_PROMPT_PARAGRAPH,
  HELP_SEARCH_PROMPT_VERSION,
  PROMPT_VERSION,
  selectSystemPrompt,
} from "./prompt.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

describe("ACTION_TOOL_PROMPT_PARAGRAPH", () => {
  it("has 519 characters, no line break and the SHA-256 of the plan", () => {
    expect(ACTION_TOOL_PROMPT_PARAGRAPH).toHaveLength(519);
    expect(ACTION_TOOL_PROMPT_PARAGRAPH).not.toMatch(/[\r\n]/);
    expect(sha256(ACTION_TOOL_PROMPT_PARAGRAPH)).toBe(
      "c1eb3dc2a2738331674fc941cdfd834c3ca336aa84a90c7468970d0345572ecc",
    );
  });

  it("tells the model to repeat the order ID and to ask for a yes", () => {
    expect(ACTION_TOOL_PROMPT_PARAGRAPH).toContain("say the order ID again and ask the user to say yes");
    expect(ACTION_TOOL_PROMPT_PARAGRAPH).toContain('"You want to cancel order <order ID>. Say yes to confirm."');
  });
});

describe("selectSystemPrompt with the action tool", () => {
  const cases = [
    { helpSearch: false, actionTool: false, length: 1517, hash: "f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b", version: "voice-v3.3" },
    { helpSearch: true, actionTool: false, length: 1840, hash: "97982fefd31d4dca6ee8ff8567c9c3c652a7213118b4956ffcae641db6ed7470", version: "voice-v3.3+help-v1" },
    { helpSearch: false, actionTool: true, length: 2038, hash: "f27a68af036f9cfd7e7d3f3e9f00b3b48039dc975e2db3d778671bc51e1303b6", version: "voice-v3.3+action-v1" },
    { helpSearch: true, actionTool: true, length: 2361, hash: "8aa3fa067789dd6f9198d9c2a741c9b7da87e31f64b7ef6168728d3a156a5ff2", version: "voice-v3.3+help-v1+action-v1" },
  ] as const;

  it.each(cases)(
    "help $helpSearch, action $actionTool: length $length, the SHA-256 and version $version",
    ({ helpSearch, actionTool, length, hash, version }) => {
      const { systemPrompt, promptVersion } = selectSystemPrompt({ helpSearch, actionTool });
      expect(systemPrompt).toHaveLength(length);
      expect(sha256(systemPrompt)).toBe(hash);
      expect(promptVersion).toBe(version);
    },
  );

  it("has the version constants of the plan", () => {
    expect(PROMPT_VERSION).toBe("voice-v3.3");
    expect(HELP_SEARCH_PROMPT_VERSION).toBe("voice-v3.3+help-v1");
    expect(ACTION_TOOL_PROMPT_VERSION).toBe("voice-v3.3+action-v1");
    expect(HELP_ACTION_PROMPT_VERSION).toBe("voice-v3.3+help-v1+action-v1");
  });

  it("puts the help paragraph before the action paragraph, each after an empty line", () => {
    expect(selectSystemPrompt({ helpSearch: true, actionTool: true }).systemPrompt).toBe(
      `${BASE_SYSTEM_PROMPT_V3}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH}\n\n${ACTION_TOOL_PROMPT_PARAGRAPH}`,
    );
    expect(selectSystemPrompt({ helpSearch: false, actionTool: true }).systemPrompt).toBe(
      `${BASE_SYSTEM_PROMPT_V3}\n\n${ACTION_TOOL_PROMPT_PARAGRAPH}`,
    );
  });

  it("gives the default and the help prompt of main when actionTool is false or not given", () => {
    expect(selectSystemPrompt({ helpSearch: false }).systemPrompt).toBe(BASE_SYSTEM_PROMPT_V3);
    expect(selectSystemPrompt({ helpSearch: false, actionTool: false }).systemPrompt).toBe(BASE_SYSTEM_PROMPT_V3);
    expect(selectSystemPrompt({ helpSearch: true })).toEqual(selectSystemPrompt({ helpSearch: true, actionTool: false }));
    expect(selectSystemPrompt({ helpSearch: false }).systemPrompt).not.toContain("cancel_order");
    expect(selectSystemPrompt({ helpSearch: true }).systemPrompt).not.toContain("cancel_order");
  });
});
