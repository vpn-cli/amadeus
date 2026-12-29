import { describe, expect, it } from "vitest";
import { toDatasetRow } from "./build.js";
import { testRecord } from "./testing.js";
import { type DatasetRow, rowProblem, validateDataset } from "./validate.js";

const good = (): DatasetRow => toDatasetRow(testRecord());

/** Gives a copy of the good row after a change. The copy is loose JSON data, so a change can make it bad. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the changes make data that the row type forbids
function changed(change: (row: any) => void): unknown {
  const copy = JSON.parse(JSON.stringify(good())) as unknown;
  change(copy);
  return copy;
}

describe("rowProblem", () => {
  it("accepts a good row", () => {
    expect(rowProblem(good())).toBeNull();
  });

  // The message list: 0 system, 1 system, 2 user, 3 assistant with a call, 4 tool, 5 assistant.
  it.each([
    ["an unknown role", changed((row) => { row.messages[2].role = "human"; }), "messages[2].role"],
    ["no system message", changed((row) => { row.messages.splice(0, 2); }), "the first message must have the role system"],
    ["arguments as text", changed((row) => { row.messages[3].tool_calls[0].function.arguments = '{"order_id":"1"}'; }), "arguments"],
    ["an absent argument", changed((row) => { row.messages[3].tool_calls[0].function.arguments = {}; }), 'no "order_id"'],
    ["an unknown argument", changed((row) => { row.messages[3].tool_calls[0].function.arguments.x = 1; }), '"x" is not in the tool schema'],
    ["an unknown tool", changed((row) => { row.messages[3].tool_calls[0].function.name = "refund"; }), "refund is not in the tools column"],
    ["a different result id", changed((row) => { row.messages[4].tool_call_id = "call-9"; }), "call-9 has no open tool call"],
    ["a different result name", changed((row) => { row.messages[4].name = "search_help"; }), "the result has the name search_help"],
    ["no result", changed((row) => { row.messages.splice(4, 1); }), "call-1 has no result"],
    ["no final reply", changed((row) => { row.messages.pop(); }), "the last message must be an assistant reply"],
    ["an empty reply", changed((row) => { row.messages[5].content = " "; }), "no text and no tool call"],
    ["a call id that is used again", changed((row) => { row.messages.push(...row.messages.slice(2)); }), "used two times"],
    ["an unknown column", changed((row) => { row.extra = 1; }), "extra"],
    ["no tools", changed((row) => { row.tools = []; }), "tools"],
  ])("refuses %s", (_name, row, message) => {
    expect(rowProblem(row)).toContain(message);
  });
});

describe("validateDataset", () => {
  const line = JSON.stringify(good());

  it("gives the number of rows", () => {
    expect(validateDataset(`${line}\n${line}\n`)).toEqual({ ok: true, rows: 2 });
    expect(validateDataset(`${line}\r\n${line}`)).toEqual({ ok: true, rows: 2 });
  });

  it("gives the line number of the first fault", () => {
    expect(validateDataset(`${line}\n{"messages":\n{}`)).toEqual({ ok: false, line: 2, problem: "the line is not valid JSON" });
    expect(validateDataset(`${line}\n\n${line}\n`)).toMatchObject({ ok: false, line: 2 });
    expect(validateDataset("")).toEqual({ ok: false, line: 1, problem: "the file has no rows" });
  });
});
