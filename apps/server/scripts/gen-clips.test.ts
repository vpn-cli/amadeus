import { describe, expect, it } from "vitest";
import { AGENT_ERROR_CLIP_TEXT } from "../src/runtime/fallback-clip.js";
import { FALLBACK_CLIP_TEXT } from "../src/runtime/executors/store.js";
import { selectClipSpecs } from "./gen-clips.js";

// The test imports the script only. It does not call main(), so it makes no TTS request.
describe("gen-clips selectClipSpecs", () => {
  it("selectClipSpecs gives each spec with no argument", () => {
    const specs = selectClipSpecs([]);
    expect(specs.map((s) => s.key)).toEqual(["ack", "fallback", "goodbye", "fallback_error"]);
    expect(specs.map((s) => s.filename)).toEqual([
      "one-moment.pcm",
      "fallback.pcm",
      "goodbye.pcm",
      "fallback-error.pcm",
    ]);
    expect(specs.map((s) => s.text)).toEqual([
      "One moment",
      FALLBACK_CLIP_TEXT,
      "Goodbye.",
      AGENT_ERROR_CLIP_TEXT,
    ]);
  });

  it("selectClipSpecs gives one spec for --only", () => {
    const specs = selectClipSpecs(["--only", "fallback_error"]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.key).toBe("fallback_error");
    expect(specs[0]!.filename).toBe("fallback-error.pcm");
    expect(specs[0]!.text).toBe(AGENT_ERROR_CLIP_TEXT);
  });

  it("selectClipSpecs throws for an unknown key", () => {
    for (const argv of [["--only", "nope"], ["--only"], ["--all"]]) {
      let message = "";
      expect(() => {
        try {
          selectClipSpecs(argv);
        } catch (err) {
          message = (err as Error).message;
          throw err;
        }
      }).toThrow(Error);
      for (const key of ["ack", "fallback", "goodbye", "fallback_error"]) {
        expect(message).toContain(key);
      }
    }
  });
});
