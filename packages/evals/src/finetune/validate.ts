import { z } from "zod";
import { formatIssuePath } from "../scenario.js";

/**
 * The dataset row and its validator. A row is one dialog in the conversational form of TRL for tool
 * calls: a `messages` column and a `tools` column. The arguments of a tool call are an object, not text.
 */

const ToolCallSchema = z
  .object({
    id: z.string().min(1),
    type: z.literal("function"),
    function: z.object({ name: z.string().min(1), arguments: z.record(z.string(), z.unknown()) }).strict(),
  })
  .strict();

const MessageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: z.string().min(1) }).strict(),
  z.object({ role: z.literal("user"), content: z.string().min(1) }).strict(),
  z
    .object({
      role: z.literal("assistant"),
      content: z.string(),
      tool_calls: z.array(ToolCallSchema).min(1).exactOptional(),
    })
    .strict(),
  z
    .object({ role: z.literal("tool"), tool_call_id: z.string().min(1), name: z.string().min(1), content: z.string().min(1) })
    .strict(),
]);

const ToolSchema = z
  .object({
    type: z.literal("function"),
    function: z
      .object({ name: z.string().min(1), description: z.string(), parameters: z.record(z.string(), z.unknown()) })
      .strict(),
  })
  .strict();

export const DatasetRowSchema = z.object({ messages: z.array(MessageSchema).min(3), tools: z.array(ToolSchema).min(1) }).strict();

export type DatasetRow = z.infer<typeof DatasetRowSchema>;
export type DatasetMessage = DatasetRow["messages"][number];
export type DatasetTool = DatasetRow["tools"][number];

function argumentProblem(tool: DatasetTool, args: Readonly<Record<string, unknown>>): string | null {
  const required = tool.function.parameters["required"];
  const properties = tool.function.parameters["properties"];
  if (Array.isArray(required)) {
    const absent = required.find((key) => typeof key === "string" && !Object.hasOwn(args, key)) as string | undefined;
    if (absent !== undefined) {
      return `the arguments have no "${absent}"`;
    }
  }
  if (typeof properties === "object" && properties !== null) {
    const unknown = Object.keys(args).find((key) => !Object.hasOwn(properties, key));
    if (unknown !== undefined) {
      return `the argument "${unknown}" is not in the tool schema`;
    }
  }
  return null;
}

/** Gives the first fault of one row, or `null`. */
export function rowProblem(input: unknown): string | null {
  const parsed = DatasetRowSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return issue === undefined ? "the row is not valid" : `${formatIssuePath(issue.path)}: ${issue.message}`;
  }
  const { messages, tools } = parsed.data;
  if (messages[0]?.role !== "system") {
    return "messages[0]: the first message must have the role system";
  }
  const usedIds = new Set<string>();
  let open: { readonly id: string; readonly name: string }[] = [];
  let hasUser = false;
  for (const [index, message] of messages.entries()) {
    const at = `messages[${index}]`;
    if (message.role !== "tool" && open.length > 0) {
      return `${at}: tool call ${open[0]?.id ?? ""} has no result before this message`;
    }
    switch (message.role) {
      case "system":
        if (messages[index + 1]?.role !== "user" && index > 0) {
          return `${at}: a later system message must come directly before a user message`;
        }
        break;
      case "user":
        hasUser = true;
        break;
      case "tool": {
        const match = open.findIndex(({ id }) => id === message.tool_call_id);
        if (match === -1) {
          return `${at}: the result ${message.tool_call_id} has no open tool call`;
        }
        if (open[match]?.name !== message.name) {
          return `${at}: the result has the name ${message.name}, but the call has the name ${open[match]?.name ?? ""}`;
        }
        open.splice(match, 1);
        break;
      }
      case "assistant": {
        if (!hasUser) {
          return `${at}: an assistant message comes before the first user message`;
        }
        const calls = message.tool_calls ?? [];
        if (calls.length === 0 && message.content.trim() === "") {
          return `${at}: the assistant message has no text and no tool call`;
        }
        for (const call of calls) {
          const tool = tools.find((candidate) => candidate.function.name === call.function.name);
          if (tool === undefined) {
            return `${at}: the tool ${call.function.name} is not in the tools column`;
          }
          if (usedIds.has(call.id)) {
            return `${at}: the tool call id ${call.id} is used two times`;
          }
          usedIds.add(call.id);
          const problem = argumentProblem(tool, call.function.arguments);
          if (problem !== null) {
            return `${at}: ${problem}`;
          }
        }
        open = calls.map((call) => ({ id: call.id, name: call.function.name }));
        break;
      }
    }
  }
  const last = messages.at(-1);
  if (last?.role !== "assistant" || last.tool_calls !== undefined) {
    return "the last message must be an assistant reply with no tool call";
  }
  return null;
}

export type ValidateResult =
  | { readonly ok: true; readonly rows: number }
  | { readonly ok: false; readonly line: number; readonly problem: string };

/** Validates the text of a JSONL file. It stops at the first fault and gives the number of its line. */
export function validateDataset(text: string): ValidateResult {
  const lines = text.replace(/^\uFEFF/, "").split("\n").map((line) => line.replace(/\r$/, ""));
  if (lines.at(-1) === "") {
    lines.pop();
  }
  if (lines.length === 0) {
    return { ok: false, line: 1, problem: "the file has no rows" };
  }
  for (const [index, line] of lines.entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return { ok: false, line: index + 1, problem: "the line is not valid JSON" };
    }
    const problem = rowProblem(value);
    if (problem !== null) {
      return { ok: false, line: index + 1, problem };
    }
  }
  return { ok: true, rows: lines.length };
}
