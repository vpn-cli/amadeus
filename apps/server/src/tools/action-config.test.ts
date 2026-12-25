import { describe, expect, it } from "vitest";
import { ACTION_TOOL_CONFIG_OFF, loadActionToolConfig } from "./action-config.js";

describe("loadActionToolConfig", () => {
  it("ACTION_TOOL_CONFIG_OFF is frozen and has enabled false", () => {
    expect(Object.isFrozen(ACTION_TOOL_CONFIG_OFF)).toBe(true);
    expect(ACTION_TOOL_CONFIG_OFF.enabled).toBe(false);
    expect(ACTION_TOOL_CONFIG_OFF).toEqual({ enabled: false });
  });

  it.each([[{ ACTION_TOOL: "on" }], [{ ACTION_TOOL: " on " }]])("%j gives { enabled: true }", (env) => {
    expect(loadActionToolConfig(env)).toEqual({ enabled: true });
  });

  it.each([
    [{}],
    [{ ACTION_TOOL: undefined }],
    [{ ACTION_TOOL: "" }],
    [{ ACTION_TOOL: "   " }],
    [{ ACTION_TOOL: "off" }],
    [{ ACTION_TOOL: " off " }],
  ])("%j gives ACTION_TOOL_CONFIG_OFF", (env) => {
    expect(loadActionToolConfig(env)).toBe(ACTION_TOOL_CONFIG_OFF);
  });

  it.each(["ON", "true", "1", "yes", "enabled"])("ACTION_TOOL=%j throws an Error that names ACTION_TOOL", (value) => {
    expect(() => loadActionToolConfig({ ACTION_TOOL: value })).toThrow(Error);
    expect(() => loadActionToolConfig({ ACTION_TOOL: value })).toThrow(/ACTION_TOOL/);
  });

  it("gives the value in the error message", () => {
    expect(() => loadActionToolConfig({ ACTION_TOOL: "yes" })).toThrow('ACTION_TOOL must be "on" or "off", not "yes"');
  });

  it("does not read HELP_SEARCH", () => {
    expect(loadActionToolConfig({ HELP_SEARCH: "on" })).toBe(ACTION_TOOL_CONFIG_OFF);
  });
});
