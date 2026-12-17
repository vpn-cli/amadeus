import { describe, expect, it } from "vitest";
import { VOICE_TOOLS_V3, VOICE_TOOLS_V4 } from "./config.js";
import { repairQwenToolCall } from "./tool-call-repair.js";

const block = (inner: string): string => `<tool_call>\n${inner}\n</tool_call>`;

describe("repairQwenToolCall", () => {
  it("repairs <function(NAME> with one parameter", () => {
    const r = repairQwenToolCall(
      block("<function(get_order_status>\n<parameter=order_id>\n1042\n</parameter>\n</function>"),
      VOICE_TOOLS_V4,
    );
    expect(r).toEqual({
      name: "get_order_status",
      arguments: { order_id: "1042" },
      argumentsJson: '{"order_id":"1042"}',
      preText: "",
    });
  });

  it("accepts <function=NAME> and keeps the text before the block as preText", () => {
    const r = repairQwenToolCall(
      `I need to check order 1042.\n\n${block("<function=get_order_status>\n<parameter=order_id>\n1042\n</parameter>\n</function>")}`,
      VOICE_TOOLS_V4,
    );
    expect(r?.name).toBe("get_order_status");
    expect(r?.arguments).toEqual({ order_id: "1042" });
    expect(r?.preText).toBe("I need to check order 1042.");
  });

  it("repairs a tool with no parameters when the schema has no required property", () => {
    const r = repairQwenToolCall(block("<function(get_current_time>\n</function>"), VOICE_TOOLS_V3);
    expect(r).toEqual({ name: "get_current_time", arguments: {}, argumentsJson: "{}", preText: "" });
  });

  it.each([
    ["no block", "Your first order, 1042, should arrive tomorrow by 6 PM."],
    ["empty text", ""],
    ["two blocks", `${block("<function(get_order_status>\n<parameter=order_id>\n1042\n</parameter>\n</function>")}\n${block("<function(get_order_status>\n<parameter=order_id>\n1089\n</parameter>\n</function>")}`],
    ["text after the block", `${block("<function(get_order_status>\n<parameter=order_id>\n1042\n</parameter>\n</function>")} Done.`],
    ["no closing tag", "<tool_call>\n<function(get_order_status>\n<parameter=order_id>\n1042\n</parameter>\n</function>"],
    ["<function_ROW>", block("<function_ROW>\n<parameter=order_id>\n1042\n</parameter>\n</function>")],
    ["space in the parameter tag", block("<function=get_order_status>\n< parameter=order_id>\n1042\n</parameter>\n</function>")],
    ["< parameter_id>", block("<function=get_order_status>\n< parameter_id>\n1042\n</parameter>\n</function>")],
    ["<Cat=order_id>", block("<function=get_order_status>\n<Cat=order_id>\n1042\n</parameter>\n</function>")],
    ["no </function>", block("<function(get_order_status>\n<parameter=order_id>\n1042\n</parameter>")],
    ["duplicate parameter", block("<function(get_order_status>\n<parameter=order_id>\n1042\n</parameter>\n<parameter=order_id>\n1089\n</parameter>\n</function>")],
    ["unknown tool", block("<function(get_weather>\n<parameter=city>\nPune\n</parameter>\n</function>")],
    ["tool not in this tool list", block("<function(get_current_time>\n</function>")],
    ["missing required order_id", block("<function(get_order_status>\n</function>")],
    ["extra parameter", block("<function(get_order_status>\n<parameter=order_id>\n1042\n</parameter>\n<parameter=note>\nx\n</parameter>\n</function>")],
  ])("returns null for %s", (_label, text) => {
    expect(repairQwenToolCall(text, VOICE_TOOLS_V4)).toBeNull();
  });
});
