import { describe, expect, it } from "vitest";
import { HELP_SEARCH_CONFIG_OFF, loadHelpSearchConfig } from "./config.js";

describe("loadHelpSearchConfig", () => {
  it("HELP_SEARCH_CONFIG_OFF is { enabled: false }", () => {
    expect(HELP_SEARCH_CONFIG_OFF).toEqual({ enabled: false });
  });

  it.each([[{}], [{ HELP_SEARCH: "" }], [{ HELP_SEARCH: "   " }], [{ HELP_SEARCH: "off" }], [{ HELP_SEARCH: " off " }]])(
    "%j gives { enabled: false }",
    (env) => {
      expect(loadHelpSearchConfig(env)).toEqual({ enabled: false });
    },
  );

  it("gives the value in the error message", () => {
    expect(() => loadHelpSearchConfig({ HELP_SEARCH: "yes" })).toThrow('HELP_SEARCH must be "on" or "off", not "yes"');
  });
});
