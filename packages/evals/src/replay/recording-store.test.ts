import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_RECORDINGS_DIR,
  normalizeLlmStreamEvent,
  normalizeRecording,
  parseRecording,
  readRecording,
  type Recording,
  type RecordingEntry,
  RecordingFileError,
  recordingFileFor,
  serializeRecording,
  writeRecording,
} from "./recording-store.js";
import { buildLlmRequest, llmRequestKey, type LlmRequest } from "./request-key.js";

const MODEL = "qwen/qwen3.8-27b";

function entry(request: LlmRequest, events: readonly LlmStreamEvent[]): RecordingEntry {
  return { key: llmRequestKey(request), request, events };
}

const TOOL_REQUEST = buildLlmRequest(
  MODEL,
  [
    { role: "system", content: "You are a voice agent." },
    { role: "user", content: "Where is order 1042?" },
  ],
  [
    {
      name: "get_order_status",
      description: "Gives the status of one order.",
      parametersJsonSchema: { type: "object", properties: { order_id: { type: "string" } } },
    },
  ],
);

const REPLY_REQUEST = buildLlmRequest(
  MODEL,
  [
    ...TOOL_REQUEST.messages,
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
    },
    { role: "tool", content: '{"status":"in_transit"}', tool_call_id: "call_1" },
  ],
  TOOL_REQUEST.tools,
);

function sampleRecording(): Recording {
  return {
    version: 1,
    scenarioId: "order-status-basic",
    recordedAt: "2026-12-22T10:00:00.000Z",
    entries: [
      entry(TOOL_REQUEST, [
        { type: "tool_call", id: "call_1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' },
        { type: "done", finishReason: "tool_calls", usage: { promptTokens: 410, completionTokens: 21, queueTimeMs: 12.5 } },
      ]),
      entry(REPLY_REQUEST, [
        { type: "token", text: "It arrives" },
        { type: "token", text: " tomorrow." },
        { type: "done", finishReason: "stop" },
      ]),
    ],
  };
}

/** A recording as loose JSON data, so a test can make it invalid. */
interface Draft {
  version: number;
  scenarioId: string;
  recordedAt: string;
  apiKey?: string;
  entries: DraftEntry[];
}

interface DraftEntry {
  key: string;
  headers?: unknown;
  request: { model: string; toolChoice: string; messages: DraftMessage[]; tools: unknown[] };
  events: DraftEvent[];
}

interface DraftMessage {
  role: string;
  content: string | null;
  name?: string;
}

interface DraftEvent {
  type: string;
  finishReason?: string;
  index?: number;
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`No item ${index}`);
  }
  return item;
}

function entryAt(draft: Draft, entryIndex: number): DraftEntry {
  return at(draft.entries, entryIndex);
}

function messageAt(draft: Draft, entryIndex: number, messageIndex: number): DraftMessage {
  return at(entryAt(draft, entryIndex).request.messages, messageIndex);
}

function eventAt(draft: Draft, entryIndex: number, eventIndex: number): DraftEvent {
  return at(entryAt(draft, entryIndex).events, eventIndex);
}

/** A deep copy as plain JSON data, with `change` applied. The entry keys are not computed again. */
function changed(change: (draft: Draft) => void): unknown {
  const draft = JSON.parse(JSON.stringify(sampleRecording())) as Draft;
  change(draft);
  return draft;
}

function issuesOf(input: unknown): readonly string[] {
  const result = parseRecording(input);
  return result.ok ? [] : result.issues;
}

describe("parseRecording", () => {
  it("accepts a valid recording", () => {
    const result = parseRecording(JSON.parse(JSON.stringify(sampleRecording())));

    expect(result).toEqual({ ok: true, recording: sampleRecording() });
  });

  it("accepts a recording with no entries", () => {
    expect(issuesOf({ ...sampleRecording(), entries: [] })).toEqual([]);
  });

  it.each<[string, (draft: Draft) => void, string]>([
    ["another version", (draft) => (draft.version = 2), "version: "],
    ["a scenario ID that is not kebab-case", (draft) => (draft.scenarioId = "Order Status"), "scenarioId: "],
    ["a time with no UTC offset", (draft) => (draft.recordedAt = "2026-12-22T10:00:00"), "recordedAt: "],
    ["an unknown property", (draft) => (draft.apiKey = "x"), '(root): Unrecognized key: "apiKey"'],
    ["an unknown property in an entry", (draft) => (entryAt(draft, 0).headers = {}), 'entries[0]: Unrecognized key: "headers"'],
    [
      "an unknown property in a message",
      (draft) => (messageAt(draft, 0, 1).name = "x"),
      'entries[0].request.messages[1]: Unrecognized key: "name"',
    ],
    ["an unknown role", (draft) => (messageAt(draft, 0, 0).role = "developer"), "entries[0].request.messages[0].role: "],
    ["an unknown tool choice", (draft) => (entryAt(draft, 0).request.toolChoice = "none"), "entries[0].request.toolChoice: "],
    ["an unknown event type", (draft) => (eventAt(draft, 1, 0).type = "reasoning"), "entries[1].events[0].type: "],
    [
      "an unknown property in an event",
      (draft) => (eventAt(draft, 1, 0).index = 0),
      'entries[1].events[0]: Unrecognized key: "index"',
    ],
    ["a key that is not a hash", (draft) => (entryAt(draft, 0).key = "abc"), "entries[0].key: The key must be 64 hexadecimal characters"],
    ["no events", (draft) => (entryAt(draft, 1).events = []), "entries[1].events: "],
    [
      "a stream with no done event",
      (draft) => entryAt(draft, 1).events.pop(),
      "entries[1].events: The last event must be a done event",
    ],
    [
      "a done event that is not the last event",
      (draft) => entryAt(draft, 1).events.unshift({ type: "done", finishReason: "stop" }),
      "entries[1].events[0]: Only the last event can be a done event",
    ],
    [
      "an aborted stream",
      (draft) => (eventAt(draft, 1, 2).finishReason = "abort"),
      "entries[1].events[2].finishReason: A recording cannot hold an aborted stream",
    ],
    [
      "a message that was changed after the record run",
      (draft) => (messageAt(draft, 0, 1).content = "Where is order 1089?"),
      "entries[0].key: The key does not agree with the request. Record the scenario again",
    ],
    [
      "a model that was changed after the record run",
      (draft) => (entryAt(draft, 1).request.model = "openai/gpt-oss-120b"),
      "entries[1].key: The key does not agree with the request. Record the scenario again",
    ],
  ])("rejects %s", (_label, change, expectedIssue) => {
    const issues = issuesOf(changed(change));

    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain(expectedIssue);
    expect(issues[0]?.startsWith(expectedIssue.split(":")[0] ?? "")).toBe(true);
  });

  it("lists all issues of a recording", () => {
    const issues = issuesOf(
      changed((draft) => {
        draft.version = 2;
        entryAt(draft, 1).events.pop();
      }),
    );

    expect(issues).toHaveLength(2);
  });

  it("rejects a value that is not an object", () => {
    expect(issuesOf("text")).toHaveLength(1);
    expect(issuesOf(null)).toHaveLength(1);
  });
});

describe("serializeRecording", () => {
  it("writes each message, each tool and each event on one line", () => {
    const recording: Recording = {
      version: 1,
      scenarioId: "small",
      recordedAt: "2026-12-22T10:00:00.000Z",
      entries: [
        entry(buildLlmRequest("m", [{ role: "user", content: "Hi" }], [], "required"), [
          { type: "token", text: "Hello." },
          { type: "done", finishReason: "stop", usage: { promptTokens: 5, completionTokens: 2 } },
        ]),
      ],
    };

    expect(serializeRecording(recording)).toBe(
      [
        "{",
        '  "version": 1,',
        '  "scenarioId": "small",',
        '  "recordedAt": "2026-12-22T10:00:00.000Z",',
        '  "entries": [',
        "    {",
        `      "key": "${llmRequestKey(recording.entries[0]?.request ?? TOOL_REQUEST)}",`,
        '      "request": {',
        '        "model": "m",',
        '        "toolChoice": "required",',
        '        "messages": [',
        '          {"role":"user","content":"Hi"}',
        "        ],",
        '        "tools": []',
        "      },",
        '      "events": [',
        '        {"type":"token","text":"Hello."},',
        '        {"type":"done","finishReason":"stop","usage":{"promptTokens":5,"completionTokens":2}}',
        "      ]",
        "    }",
        "  ]",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("writes a recording with no entries", () => {
    const text = serializeRecording({ ...sampleRecording(), entries: [] });

    expect(text).toContain('  "entries": []\n}\n');
    expect(JSON.parse(text)).toEqual({ ...sampleRecording(), entries: [] });
  });

  it("gives JSON text that is equal to the recording when it is read back", () => {
    const text = serializeRecording(sampleRecording());

    expect(JSON.parse(text)).toEqual(sampleRecording());
    expect(parseRecording(JSON.parse(text))).toEqual({ ok: true, recording: sampleRecording() });
    expect(text.endsWith("}\n")).toBe(true);
  });

  it("gives equal text for equal data with another sequence of the fields", () => {
    const sample = sampleRecording();
    const reordered = {
      entries: sample.entries.map((item) => ({
        events: item.events.map((event) => Object.fromEntries(Object.entries(event).reverse())),
        request: {
          tools: item.request.tools,
          messages: item.request.messages.map((message) => Object.fromEntries(Object.entries(message).reverse())),
          toolChoice: item.request.toolChoice,
          model: item.request.model,
        },
        key: item.key,
      })),
      recordedAt: sample.recordedAt,
      scenarioId: sample.scenarioId,
      version: sample.version,
    } as unknown as Recording;

    expect(serializeRecording(reordered)).toBe(serializeRecording(sample));
  });

  it("leaves out a field that is not a part of the recording format", () => {
    const sample = sampleRecording();
    const withExtra = {
      ...sample,
      apiKey: "secret-value",
      entries: sample.entries.map((item) => ({
        ...item,
        headers: { authorization: "secret-value" },
        events: item.events.map((event) => ({ ...event, raw: "secret-value" })),
      })),
    } as unknown as Recording;

    expect(serializeRecording(withExtra)).toBe(serializeRecording(sample));
    expect(serializeRecording(withExtra)).not.toContain("secret-value");
  });
});

describe("normalizeRecording and normalizeLlmStreamEvent", () => {
  it("gives an equal recording for a recording that is normalized", () => {
    expect(normalizeRecording(sampleRecording())).toEqual(sampleRecording());
    expect(normalizeRecording(normalizeRecording(sampleRecording()))).toEqual(normalizeRecording(sampleRecording()));
  });

  it("keeps the usage of a done event, and leaves out a usage that is undefined", () => {
    const withUsage: LlmStreamEvent = { type: "done", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 2 } };
    const noUsage = { type: "done", finishReason: "stop", usage: undefined } as unknown as LlmStreamEvent;

    expect(normalizeLlmStreamEvent(withUsage)).toEqual(withUsage);
    expect(Object.keys(normalizeLlmStreamEvent(noUsage))).toEqual(["type", "finishReason"]);
  });
});

describe("recordingFileFor", () => {
  it("gives the same path below the recording directory", () => {
    expect(recordingFileFor("conversation/order-status-basic.json", path.join("root", "recordings"))).toBe(
      path.join("root", "recordings", "conversation", "order-status-basic.json"),
    );
  });

  it("uses the recording directory of this package as the default", () => {
    expect(recordingFileFor("a.json")).toBe(path.join(DEFAULT_RECORDINGS_DIR, "a.json"));
    expect(DEFAULT_RECORDINGS_DIR.split(path.sep).slice(-3)).toEqual(["packages", "evals", "recordings"]);
  });

  it.each(["../outside.json", "conversation/../../outside.json", "/etc/outside.json", "conversation//a.json", "./a.json"])(
    "rejects the path %s",
    (scenarioFile) => {
      expect(() => recordingFileFor(scenarioFile, "recordings")).toThrow("must be a path from the scenario directory");
    },
  );
});

describe("readRecording and writeRecording", () => {
  let dir: string;

  async function problemsOf(action: () => Promise<unknown>): Promise<readonly string[]> {
    try {
      await action();
    } catch (err) {
      if (err instanceof RecordingFileError) {
        return err.problems;
      }
      throw err;
    }
    throw new Error("Expected a RecordingFileError");
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-rec-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes a file and reads back an equal recording", async () => {
    const file = recordingFileFor("conversation/order-status-basic.json", dir);

    await writeRecording(file, sampleRecording());

    expect(await readRecording(file)).toEqual(sampleRecording());
    expect(await readFile(file, "utf8")).toBe(serializeRecording(sampleRecording()));
  });

  it("replaces a file that exists", async () => {
    const file = path.join(dir, "order-status-basic.json");
    await writeRecording(file, sampleRecording());
    const second = { ...sampleRecording(), recordedAt: "2026-12-23T08:30:00+05:30", entries: [] };

    await writeRecording(file, second);

    expect(await readRecording(file)).toEqual(second);
  });

  it("gives null if the file does not exist", async () => {
    expect(await readRecording(path.join(dir, "conversation", "no-file.json"))).toBeNull();
  });

  it("reports text that is not JSON", async () => {
    const file = path.join(dir, "order-status-basic.json");
    await writeFile(file, "{ not json", "utf8");

    const problems = await problemsOf(() => readRecording(file));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not valid JSON");
  });

  it("reports the schema issues of a file, with the file path in the message", async () => {
    const file = path.join(dir, "order-status-basic.json");
    await writeFile(file, JSON.stringify(changed((draft) => (messageAt(draft, 0, 1).content = "Changed."))), "utf8");

    await expect(readRecording(file)).rejects.toThrow(`Recording problems in ${file} (1):`);
    expect(await problemsOf(() => readRecording(file))).toEqual([
      "entries[0].key: The key does not agree with the request. Record the scenario again",
    ]);
  });

  it("reports a file name that does not agree with the scenario ID", async () => {
    const file = path.join(dir, "another-name.json");
    await mkdir(dir, { recursive: true });
    await writeFile(file, serializeRecording(sampleRecording()), "utf8");

    expect(await problemsOf(() => readRecording(file))).toEqual([
      'the file name must be "order-status-basic.json", because the scenarioId is "order-status-basic"',
    ]);
  });

  it("does not write a recording that is not valid", async () => {
    const file = path.join(dir, "conversation", "order-status-basic.json");
    const sample = sampleRecording();
    const aborted: Recording = {
      ...sample,
      entries: [entry(TOOL_REQUEST, [{ type: "token", text: "It" }, { type: "done", finishReason: "abort" }])],
    };

    expect(await problemsOf(() => writeRecording(file, aborted))).toEqual([
      "entries[0].events[1].finishReason: A recording cannot hold an aborted stream",
    ]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("does not write a recording to a file name that does not agree with the scenario ID", async () => {
    const file = path.join(dir, "another-name.json");

    expect(await problemsOf(() => writeRecording(file, sampleRecording()))).toEqual([
      'the file name must be "order-status-basic.json", because the scenarioId is "order-status-basic"',
    ]);
    expect(await readdir(dir)).toEqual([]);
  });
});
