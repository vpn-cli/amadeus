import { describe, expect, it } from "vitest";
import { HELP_SEARCH_CONFIG_OFF, loadHelpSearchConfig } from "./config.js";

// Locked test of the verifier (run 20261225-0434-helpkb, subtask S5). Do not change it.

describe("verify S5: loadHelpSearchConfig", () => {
  it("HELP_SEARCH_CONFIG_OFF is { enabled: false } and frozen", () => {
    expect(HELP_SEARCH_CONFIG_OFF).toEqual({ enabled: false });
    expect(Object.isFrozen(HELP_SEARCH_CONFIG_OFF)).toBe(true);
  });

  it.each([
    [{}],
    [{ HELP_SEARCH: undefined }],
    [{ HELP_SEARCH: "" }],
    [{ HELP_SEARCH: "   " }],
    [{ HELP_SEARCH: "off" }],
  ])("%j gives { enabled: false }", (env) => {
    expect(loadHelpSearchConfig(env)).toEqual({ enabled: false });
  });

  it.each([[{ HELP_SEARCH: "on" }], [{ HELP_SEARCH: " on " }]])("%j gives { enabled: true }", (env) => {
    expect(loadHelpSearchConfig(env)).toEqual({ enabled: true });
  });

  it.each(["true", "ON", "1", "yes", "Off", "enabled"])(
    "HELP_SEARCH=%j throws an Error whose message contains HELP_SEARCH",
    (value) => {
      expect(() => loadHelpSearchConfig({ HELP_SEARCH: value })).toThrow(Error);
      expect(() => loadHelpSearchConfig({ HELP_SEARCH: value })).toThrow(/HELP_SEARCH/);
    },
  );

  it("reads only HELP_SEARCH", () => {
    expect(loadHelpSearchConfig({ CALL_SUMMARY: "on", HELP: "on" })).toEqual({ enabled: false });
  });
});
