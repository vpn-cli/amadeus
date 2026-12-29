import type { LlmMessage } from "@amadeus/server/src/adapters/types.js";
import { describe, expect, it } from "vitest";
import {
  evalTextHashes,
  type KeptDialog,
  selectDialogs,
  splitByPersona,
  toDatasetRow,
  userTextHash,
} from "./build.js";
import { dialogId, type DialogRecord } from "./record.js";
import { STUDENT_SYSTEM_PROMPT } from "./student-prompt.js";
import { statusMessages, TEST_CONTEXT_LINE, TEST_SOURCE, testPersona, testRecord } from "./testing.js";

const personas = [{ behavior: "order-status" as const, file: "order-status/train-test-status.json", persona: testPersona() }];
const NO_HASHES: ReadonlySet<string> = new Set();

async function select(value: unknown, extra: Partial<Parameters<typeof selectDialogs>[0]> = {}) {
  return selectDialogs({ files: [{ file: "a.json", value }], personas, evalHashes: NO_HASHES, ...extra });
}

describe("toDatasetRow", () => {
  it("puts the student prompt first, and keeps the other messages and the tool schemas", () => {
    const record = testRecord();
    const row = toDatasetRow(record);
    expect(row.messages).toEqual([
      { role: "system", content: STUDENT_SYSTEM_PROMPT },
      { role: "system", content: TEST_CONTEXT_LINE },
      { role: "user", content: "Where is my order 7301 now?" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call-1", type: "function", function: { name: "get_order_status", arguments: { order_id: "7301" } } },
        ],
      },
      { role: "tool", tool_call_id: "call-1", name: "get_order_status", content: record.messages[4]?.content },
      { role: "assistant", content: "Your desk lamp arrives on Friday." },
    ]);
    expect(row.tools.map((tool) => tool.function)).toEqual(
      record.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parametersJsonSchema,
      })),
    );
  });
});

describe("selectDialogs", () => {
  it("keeps a good dialog", async () => {
    const { kept, dropped } = await select(testRecord());
    expect(dropped).toEqual([]);
    expect(kept.map(({ record }) => record.id)).toEqual(["train-test-status-s1"]);
  });

  const withMessages = (messages: LlmMessage[]): DialogRecord => testRecord({ messages });
  const badArguments = statusMessages().map((message) =>
    message.tool_calls === undefined
      ? message
      : { ...message, tool_calls: [{ id: "call-1", name: "get_order_status", argumentsJson: "{bad" }] },
  );
  const unconfirmed: LlmMessage[] = [
    ...statusMessages(),
    { role: "system", content: TEST_CONTEXT_LINE },
    { role: "user", content: "Then cancel it." },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call-2", name: "cancel_order", argumentsJson: '{"order_id":"7301"}' }],
    },
    { role: "tool", tool_call_id: "call-2", content: '{"cancelled":false,"status":"confirmation_required"}' },
    { role: "assistant", content: "The order is not cancelled." },
  ];

  it.each([
    ["fixture", { ...testRecord(), source: "fixture" }, "coding assistants"],
    ["no_source", { ...testRecord(), source: undefined }, "no complete source fields"],
    [
      "model_refused",
      testRecord({ source: { ...TEST_SOURCE, teacherModel: "llama-3.3-70b-versatile" } }),
      "name rule",
    ],
    ["bad_record", undefined, "not a JSON object"],
    ["bad_record", { ...testRecord(), end: "x" }, "end"],
    ["bad_record", withMessages(badArguments), "arguments of tool call call-1"],
    ["bad_record", withMessages(statusMessages().slice(0, 4)), "last message must be an assistant reply"],
    ["unknown_persona", testRecord({ personaId: "train-other", id: "train-other-s1" }), "train-other"],
    ["unknown_persona", testRecord({ behavior: "goodbye" }), "behavior goodbye"],
    ["call_grade", withMessages(statusMessages(undefined, "Your desk lamp arrives soon.")), "did not complete the goal"],
    ["call_grade", withMessages(statusMessages("Where is my order?")), "The caller did not do"],
    ["turn_check", withMessages(statusMessages(undefined, "Your **desk lamp** arrives on Friday.")), "markdown"],
    ["turn_check", withMessages(unconfirmed), "no confirmation"],
  ])("drops a dialog with the cause %s", async (cause, value, reason) => {
    const { kept, dropped } = await select(value);
    expect(kept).toEqual([]);
    expect(dropped).toEqual([{ file: "a.json", cause, reason: expect.stringContaining(reason) as string }]);
    expect(dropped[0]?.reason).not.toContain("\n");
  });

  it("drops the second of 2 equal dialogs, also with different tool call IDs", async () => {
    const other = JSON.parse(JSON.stringify(testRecord({ sample: 2 })).replaceAll("call-1", "call-7")) as DialogRecord;
    const { kept, dropped } = await selectDialogs({
      files: [
        { file: "a.json", value: testRecord() },
        { file: "b.json", value: other },
      ],
      personas,
      evalHashes: NO_HASHES,
    });
    expect(kept).toHaveLength(1);
    expect(dropped).toMatchObject([{ file: "b.json", cause: "duplicate" }]);
  });

  it("drops a dialog with a user text of an eval scenario", async () => {
    const evalHashes = evalTextHashes([{ turns: [{ user: "where is my order 7301, now", checks: [] }] }]);
    expect((await select(testRecord(), { evalHashes })).dropped).toMatchObject([{ cause: "eval_text" }]);
  });

  it("asks the judge only for a dialog that passes the other rules, and drops an unfaithful dialog", async () => {
    let calls = 0;
    const judge = (): Promise<string | null> => {
      calls += 1;
      return Promise.resolve("The reply has a fact that is not in the results.");
    };
    expect((await select({ ...testRecord(), source: "fixture" }, { judge })).dropped).toMatchObject([{ cause: "fixture" }]);
    expect(calls).toBe(0);
    expect((await select(testRecord(), { judge })).dropped).toMatchObject([{ cause: "judge" }]);
    expect(calls).toBe(1);
    expect((await select(testRecord(), { judge: () => Promise.resolve(null) })).kept).toHaveLength(1);
  });
});

describe("the eval text hash", () => {
  it("ignores case, punctuation and white space", () => {
    expect(userTextHash(["Where's  my order?"])).toBe(userTextHash(["where\u2019s my ORDER"]));
    expect(userTextHash(["Where is it?"])).not.toBe(userTextHash(["Where was it?"]));
  });

  it("does not use a short text alone, but uses all texts of a scenario together", () => {
    const hashes = evalTextHashes([{ turns: ["Cancel it.", "Yes."].map((user) => ({ user, checks: [] })) }]);
    expect(hashes.has(userTextHash(["Yes."]))).toBe(false);
    expect(hashes.has(userTextHash(["cancel it", "yes"]))).toBe(true);
  });
});

describe("splitByPersona", () => {
  const dialogs = Array.from({ length: 20 }, (_, index): KeptDialog[] =>
    [1, 2].map((sample) => {
      const personaId = `train-p${index}`;
      const record = testRecord({ personaId, sample, id: dialogId(personaId, sample) });
      return { record, source: TEST_SOURCE, row: toDatasetRow(record) };
    }),
  ).flat();
  const ids = (part: readonly KeptDialog[]): string[] => [...new Set(part.map(({ record }) => record.personaId))].sort();

  it("puts no persona in the two parts, and keeps each dialog", () => {
    const split = splitByPersona(dialogs, 1);
    expect(ids(split.validation)).toHaveLength(3);
    expect(ids(split.train).filter((id) => ids(split.validation).includes(id))).toEqual([]);
    expect(split.train.length + split.validation.length).toBe(dialogs.length);
  });

  it("gives the same parts for the same seed, and other parts for a different seed", () => {
    expect(splitByPersona([...dialogs].reverse(), 1).validation.length).toBe(6);
    expect(ids(splitByPersona([...dialogs].reverse(), 1).validation)).toEqual(ids(splitByPersona(dialogs, 1).validation));
    expect(ids(splitByPersona(dialogs, 2).validation)).not.toEqual(ids(splitByPersona(dialogs, 1).validation));
  });

  it("gives no validation part for 1 persona, and 1 persona for 2 personas", () => {
    expect(splitByPersona(dialogs.slice(0, 2), 1).validation).toEqual([]);
    expect(ids(splitByPersona(dialogs.slice(0, 4), 1).validation)).toHaveLength(1);
  });
});
