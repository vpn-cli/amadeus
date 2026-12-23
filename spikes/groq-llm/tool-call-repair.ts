/**
 * Offline repair check (U6): a strict parser for the qwen tool-call text that Groq returns in
 * `failed_generation` of a `tool_use_failed` error. Spike only; the app does not use it.
 */
import type { OpenAiToolDefinition } from "./config.js";

export interface RepairedToolCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, string>>;
  readonly argumentsJson: string;
  /** Text before the `<tool_call>` block, trimmed (`""` when there is none). */
  readonly preText: string;
}

const NAME = "[A-Za-z_][A-Za-z0-9_]*";
const FUNCTION_OPEN = new RegExp(`^<function(?:=|\\()(${NAME})>$`);
const PARAMETER = new RegExp(`<parameter=(${NAME})>\\n([\\s\\S]*?)\\n</parameter>\\n`, "y");

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/**
 * Strict check of the parameter schema subset that the spike tools use: `type: "object"`,
 * `properties` with `type: "string"` (or `["string", "null"]`), `required`, and
 * `additionalProperties: false`. Any other keyword or type fails the check.
 */
function argumentsMatchSchema(
  args: Readonly<Record<string, string>>,
  schema: Record<string, unknown>,
): boolean {
  const allowedKeys = new Set(["type", "properties", "required", "additionalProperties"]);
  if (Object.keys(schema).some((k) => !allowedKeys.has(k)) || schema.type !== "object") {
    return false;
  }
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = (schema.required ?? []) as readonly string[];
  for (const key of required) {
    if (!(key in args)) {
      return false;
    }
  }
  for (const key of Object.keys(args)) {
    const prop = properties[key];
    if (prop === undefined) {
      if (schema.additionalProperties === false) {
        return false;
      }
      continue;
    }
    const type = prop.type;
    const isString =
      type === "string" ||
      (Array.isArray(type) && type.includes("string") && type.every((t) => t === "string" || t === "null"));
    if (!isString) {
      return false;
    }
  }
  return true;
}

/**
 * Returns the tool call in `failedGeneration`, or `null`. It accepts exactly one
 * `<tool_call>...</tool_call>` block (text before the block is allowed, text after it is not).
 * The block holds `<function=NAME>` or `<function(NAME>`, zero or more
 * `<parameter=KEY>\nVALUE\n</parameter>` items, and `</function>`. NAME must be a tool in `tools`,
 * and the arguments must pass that tool's parameter schema. Every other input gives `null`.
 */
export function repairQwenToolCall(
  failedGeneration: string,
  tools: readonly OpenAiToolDefinition[],
): RepairedToolCall | null {
  const text = failedGeneration.replace(/\r\n/g, "\n");
  if (countOf(text, "<tool_call>") !== 1 || countOf(text, "</tool_call>") !== 1) {
    return null;
  }
  const open = text.indexOf("<tool_call>");
  const close = text.indexOf("</tool_call>");
  if (close < open || text.slice(close + "</tool_call>".length).trim() !== "") {
    return null;
  }
  const preText = text.slice(0, open).trim();
  const body = text.slice(open + "<tool_call>".length, close);
  if (!body.startsWith("\n") || !body.endsWith("\n")) {
    return null;
  }
  const inner = body.slice(1, -1);
  const firstNewline = inner.indexOf("\n");
  if (firstNewline === -1) {
    return null;
  }
  const nameMatch = FUNCTION_OPEN.exec(inner.slice(0, firstNewline));
  if (nameMatch === null) {
    return null;
  }
  const name = nameMatch[1]!;
  const rest = `${inner.slice(firstNewline + 1)}\n`;
  if (!rest.endsWith("</function>\n")) {
    return null;
  }
  const paramsText = rest.slice(0, -"</function>\n".length);

  const args: Record<string, string> = {};
  PARAMETER.lastIndex = 0;
  let pos = 0;
  while (pos < paramsText.length) {
    PARAMETER.lastIndex = pos;
    const m = PARAMETER.exec(paramsText);
    if (m === null) {
      return null;
    }
    const key = m[1]!;
    const value = m[2]!;
    if (key in args || value.includes("<parameter") || value.includes("</parameter>")) {
      return null;
    }
    args[key] = value;
    pos = PARAMETER.lastIndex;
  }

  const tool = tools.find((t) => t.function.name === name);
  if (tool === undefined || !argumentsMatchSchema(args, tool.function.parameters)) {
    return null;
  }
  return { name, arguments: args, argumentsJson: JSON.stringify(args), preText };
}
