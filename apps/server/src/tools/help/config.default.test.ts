// Locked test of the verifier (run 20261227-0135-promptfix, subtask S4). Do not change it.
// The default of HELP_SEARCH comes from the prompt version: on for voice-v4.
import { describe, expect, it } from "vitest";
import { HELP_SEARCH_CONFIG_OFF, loadHelpSearchConfig } from "./config.js";

describe("loadHelpSearchConfig with a default", () => {
  it("gives enabled true when HELP_SEARCH has no value and the default is on", () => {
    expect(loadHelpSearchConfig({}, true)).toEqual({ enabled: true });
    expect(loadHelpSearchConfig({ HELP_SEARCH: "" }, true)).toEqual({ enabled: true });
    expect(loadHelpSearchConfig({ HELP_SEARCH: "  " }, true)).toEqual({ enabled: true });
  });

  it("keeps HELP_SEARCH=off and HELP_SEARCH=on when the default is on", () => {
    expect(loadHelpSearchConfig({ HELP_SEARCH: "off" }, true)).toEqual({ enabled: false });
    expect(loadHelpSearchConfig({ HELP_SEARCH: "on" }, true)).toEqual({ enabled: true });
  });

  it("throws for a wrong value when the default is on", () => {
    expect(() => loadHelpSearchConfig({ HELP_SEARCH: "yes" }, true)).toThrow(/HELP_SEARCH/);
  });

  it("keeps the old default (off) with no second argument and with false", () => {
    expect(loadHelpSearchConfig({})).toBe(HELP_SEARCH_CONFIG_OFF);
    expect(loadHelpSearchConfig({}, false)).toBe(HELP_SEARCH_CONFIG_OFF);
    expect(loadHelpSearchConfig({ HELP_SEARCH: "" }, false)).toBe(HELP_SEARCH_CONFIG_OFF);
  });
});
