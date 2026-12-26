// Locked test of the verifier (run 20261227-0135-promptfix, subtask S3). Do not change it.
// tools-v5: shorter descriptions, the same names, order, key order and argument schemas as tools-v4.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ToolDefinition } from "../adapters/types.js";
import {
  AppToolExecutor,
  toolDefinitionsFor,
  toolSchemaVersionOf,
  TOOL_SCHEMA_VERSION_V5,
  TOOLS_V4_ACTION_DEFINITIONS,
  TOOLS_V4_DEFINITIONS,
  TOOLS_V4_HELP_ACTION_DEFINITIONS,
  TOOLS_V4_HELP_DEFINITIONS,
  TOOLS_V5_ACTION_DEFINITIONS,
  TOOLS_V5_DEFINITIONS,
  TOOLS_V5_HELP_ACTION_DEFINITIONS,
  TOOLS_V5_HELP_DEFINITIONS,
} from "./registry.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const jsonChars = (list: readonly ToolDefinition[]): number =>
  list.reduce((sum, definition) => sum + JSON.stringify(definition).length, 0);

function stripDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDescriptions);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (key !== "description") out[key] = stripDescriptions(inner);
    }
    return out;
  }
  return value;
}

const PAIRS = [
  { v4: TOOLS_V4_DEFINITIONS, v5: TOOLS_V5_DEFINITIONS, helpSearch: false, actionTool: false },
  { v4: TOOLS_V4_HELP_DEFINITIONS, v5: TOOLS_V5_HELP_DEFINITIONS, helpSearch: true, actionTool: false },
  { v4: TOOLS_V4_ACTION_DEFINITIONS, v5: TOOLS_V5_ACTION_DEFINITIONS, helpSearch: false, actionTool: true },
  { v4: TOOLS_V4_HELP_ACTION_DEFINITIONS, v5: TOOLS_V5_HELP_ACTION_DEFINITIONS, helpSearch: true, actionTool: true },
] as const;

describe("tools-v5", () => {
  it("has shorter JSON than tools-v4 (base: 344 and 1200 characters)", () => {
    expect(jsonChars(TOOLS_V5_DEFINITIONS)).toBeLessThanOrEqual(280);
    expect(jsonChars(TOOLS_V5_HELP_ACTION_DEFINITIONS)).toBeLessThanOrEqual(960);
  });

  it("keeps the names, the order, the key order and the argument schemas of tools-v4", () => {
    for (const { v4, v5 } of PAIRS) {
      expect(v5.map((d) => d.name)).toEqual(v4.map((d) => d.name));
      expect(JSON.stringify(stripDescriptions(v5))).toBe(JSON.stringify(stripDescriptions(v4)));
      v5.forEach((definition, index) => {
        expect(stripDescriptions(definition.parametersJsonSchema)).toEqual(stripDescriptions(v4[index]!.parametersJsonSchema));
        expect(definition.description.length).toBeGreaterThan(0);
      });
    }
  });

  it("keeps tools-v4 as the default and byte-identical to base 8c2aec2", () => {
    for (const { v4, v5, helpSearch, actionTool } of PAIRS) {
      expect(toolDefinitionsFor({ helpSearch, actionTool })).toBe(v4);
      expect(toolDefinitionsFor({ helpSearch, actionTool, version: "tools-v4" })).toBe(v4);
      expect(toolDefinitionsFor({ helpSearch, actionTool, version: "tools-v5" })).toBe(v5);
    }
    expect(sha256(JSON.stringify(TOOLS_V4_DEFINITIONS))).toBe("9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7");
    expect(sha256(JSON.stringify(TOOLS_V4_HELP_ACTION_DEFINITIONS))).toBe(
      "c040a4ba78b9b01606635f3bd6e8060caf30327bc40892c791d5e6142eef7a53",
    );
  });

  it("gives the 8 tool schema version labels", () => {
    expect(TOOL_SCHEMA_VERSION_V5).toBe("tools-v5");
    expect(toolSchemaVersionOf(TOOLS_V4_DEFINITIONS)).toBe("tools-v4");
    expect(toolSchemaVersionOf(TOOLS_V4_HELP_DEFINITIONS)).toBe("tools-v4+help-v1");
    expect(toolSchemaVersionOf(TOOLS_V4_ACTION_DEFINITIONS)).toBe("tools-v4+action-v1");
    expect(toolSchemaVersionOf(TOOLS_V4_HELP_ACTION_DEFINITIONS)).toBe("tools-v4+help-v1+action-v1");
    expect(toolSchemaVersionOf(TOOLS_V5_DEFINITIONS)).toBe("tools-v5");
    expect(toolSchemaVersionOf(TOOLS_V5_HELP_DEFINITIONS)).toBe("tools-v5+help-v2");
    expect(toolSchemaVersionOf(TOOLS_V5_ACTION_DEFINITIONS)).toBe("tools-v5+action-v2");
    expect(toolSchemaVersionOf(TOOLS_V5_HELP_ACTION_DEFINITIONS)).toBe("tools-v5+help-v2+action-v2");
  });

  it("gives the tools-v5 list to an AppToolExecutor with toolsVersion tools-v5", () => {
    expect(new AppToolExecutor({ toolsVersion: "tools-v5" }).definitions).toBe(TOOLS_V5_DEFINITIONS);
    expect(new AppToolExecutor().definitions).toBe(TOOLS_V4_DEFINITIONS);
  });
});
