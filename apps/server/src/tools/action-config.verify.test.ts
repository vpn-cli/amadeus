import { describe, expect, it } from "vitest";
import { ACTION_TOOL_CONFIG_OFF, loadActionToolConfig, type ActionToolConfig } from "./action-config.js";

// Locked test of the verifier (run 20261225-0820-action, subtask S4). Do not change it.

describe("verify S4: loadActionToolConfig", () => {
  it.each([["on"], [" on "], ["\ton\n"]])("gives enabled true for %j", (value) => {
    const config: ActionToolConfig = loadActionToolConfig({ ACTION_TOOL: value });
    expect(config).toEqual({ enabled: true });
  });

  it.each([[undefined], [""], ["   "], ["off"], [" off "]])("gives ACTION_TOOL_CONFIG_OFF for %j", (value) => {
    expect(loadActionToolConfig({ ACTION_TOOL: value })).toBe(ACTION_TOOL_CONFIG_OFF);
  });

  it("gives ACTION_TOOL_CONFIG_OFF for an env with no ACTION_TOOL", () => {
    expect(loadActionToolConfig({})).toBe(ACTION_TOOL_CONFIG_OFF);
    expect(loadActionToolConfig({ HELP_SEARCH: "on" })).toBe(ACTION_TOOL_CONFIG_OFF);
  });

  it.each([["ON"], ["true"], ["1"], ["yes"], ["enabled"], ["Off"], ["maybe"]])(
    "throws an Error that names ACTION_TOOL for %j",
    (value) => {
      expect(() => loadActionToolConfig({ ACTION_TOOL: value })).toThrow(Error);
      expect(() => loadActionToolConfig({ ACTION_TOOL: value })).toThrow(/ACTION_TOOL/);
    },
  );

  it("ACTION_TOOL_CONFIG_OFF is frozen and has enabled false", () => {
    expect(Object.isFrozen(ACTION_TOOL_CONFIG_OFF)).toBe(true);
    expect(ACTION_TOOL_CONFIG_OFF.enabled).toBe(false);
  });
});
