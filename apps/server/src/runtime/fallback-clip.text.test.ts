// Locked test of the verifier (run 20261227-0135-promptfix, subtask S1). Do not change it.
// The clip text by cause: the agent error text after an LLM, tool or TTS failure, and the
// not-heard text only for audio that was not heard or not understood.
import { describe, expect, it } from "vitest";
import { FALLBACK_CLIP_TEXT } from "./executors/store.js";
import { AGENT_ERROR_CLIP_TEXT } from "./fallback-clip.js";

describe("fallback clip texts by cause", () => {
  it("AGENT_ERROR_CLIP_TEXT is the agent error text", () => {
    expect(AGENT_ERROR_CLIP_TEXT).toBe("Sorry, I am having trouble on my side. Please try again in a moment.");
  });

  it("FALLBACK_CLIP_TEXT is still the not-heard text", () => {
    expect(FALLBACK_CLIP_TEXT).toBe("Sorry, I didn't catch that, could you repeat?");
  });
});
