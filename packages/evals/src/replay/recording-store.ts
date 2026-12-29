import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { z } from "zod";
import { EVAL_LLM_PROVIDERS, type EvalLlmProvider } from "../llm-provider.js";
import { formatIssuePath, ScenarioIdSchema } from "../scenario.js";
import { llmRequestKey, normalizeLlmRequest, type LlmRequest } from "./request-key.js";

/** The version of the recording file format. A file with another version is rejected. */
export const RECORDING_VERSION = 1 as const;

/** The recording directory of this package. */
export const DEFAULT_RECORDINGS_DIR = fileURLToPath(new URL("../../recordings", import.meta.url));

/** One LLM request and the complete stream of events that the LLM gave for it. */
export interface RecordingEntry {
  /** `llmRequestKey(request)`. */
  readonly key: string;
  readonly request: LlmRequest;
  /** The events in the sequence of the stream. The last event is a `done` event. */
  readonly events: readonly LlmStreamEvent[];
}

/**
 * The LLM responses of one scenario, in the sequence of the requests. A recording holds prompts
 * and replies only. It holds no API key and no HTTP header.
 */
export interface Recording {
  readonly version: typeof RECORDING_VERSION;
  readonly scenarioId: string;
  /** The time of the record run, as an ISO date and time with a UTC offset. */
  readonly recordedAt: string;
  /** The provider of the LLM that made the recording. No key means groq (see `recordingProviderOf`). */
  readonly provider?: EvalLlmProvider;
  readonly entries: readonly RecordingEntry[];
}

/**
 * The provider of the LLM that made a recording. A recording with no `provider` key counts as groq:
 * groq was the only provider before the key existed, and a groq run still writes no key. The value is
 * fixed here. It does not follow `DEFAULT_EVAL_LLM_PROVIDER`, because a new default does not change old files.
 */
export function recordingProviderOf(recording: Pick<Recording, "provider">): EvalLlmProvider {
  return recording.provider ?? "groq";
}

const ToolCallSchema = z.object({ id: z.string(), name: z.string(), argumentsJson: z.string() }).strict();

export const LlmMessageSchema = z
  .object({
    role: z.enum(["system", "user", "assistant", "tool"]),
    content: z.string().nullable(),
    tool_call_id: z.string().exactOptional(),
    tool_calls: z.array(ToolCallSchema).exactOptional(),
  })
  .strict();

export const ToolDefinitionSchema = z
  .object({
    name: z.string().min(1),
    description: z.string(),
    parametersJsonSchema: z.record(z.string(), z.unknown()),
  })
  .strict();

const LlmRequestSchema = z
  .object({
    model: z.string().min(1),
    toolChoice: z.enum(["auto", "required"]),
    messages: z.array(LlmMessageSchema).min(1),
    tools: z.array(ToolDefinitionSchema),
  })
  .strict();

const LlmUsageSchema = z
  .object({
    promptTokens: z.number(),
    completionTokens: z.number(),
    queueTimeMs: z.number().exactOptional(),
  })
  .strict();

const LlmStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("token"), text: z.string() }).strict(),
  z.object({ type: z.literal("tool_call"), id: z.string(), name: z.string(), argumentsJson: z.string() }).strict(),
  z
    .object({
      type: z.literal("done"),
      finishReason: z.enum(["stop", "tool_calls", "length", "abort"]),
      usage: LlmUsageSchema.exactOptional(),
    })
    .strict(),
]);

/** The format of `llmRequestKey`: a SHA-256 hash as lower-case hexadecimal text. */
const KEY_FORMAT = /^[0-9a-f]{64}$/;

const RecordingEntrySchema = z
  .object({
    key: z.string().regex(KEY_FORMAT, "The key must be 64 hexadecimal characters"),
    request: LlmRequestSchema,
    events: z.array(LlmStreamEventSchema).min(1),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const lastIndex = entry.events.length - 1;
    entry.events.forEach((event, index) => {
      if (event.type === "done" && index !== lastIndex) {
        ctx.addIssue({ code: "custom", path: ["events", index], message: "Only the last event can be a done event" });
      }
    });
    const last = entry.events[lastIndex];
    if (last !== undefined && last.type !== "done") {
      ctx.addIssue({ code: "custom", path: ["events"], message: "The last event must be a done event" });
    }
    if (last?.type === "done" && last.finishReason === "abort") {
      ctx.addIssue({
        code: "custom",
        path: ["events", lastIndex, "finishReason"],
        message: "A recording cannot hold an aborted stream",
      });
    }
    if (KEY_FORMAT.test(entry.key) && llmRequestKey(entry.request) !== entry.key) {
      ctx.addIssue({
        code: "custom",
        path: ["key"],
        message: "The key does not agree with the request. Record the scenario again",
      });
    }
  });

export const RecordingSchema = z
  .object({
    version: z.literal(RECORDING_VERSION),
    scenarioId: ScenarioIdSchema,
    recordedAt: z.iso.datetime({ offset: true }),
    provider: z.enum(EVAL_LLM_PROVIDERS).exactOptional(),
    entries: z.array(RecordingEntrySchema),
  })
  .strict();

export type RecordingParseResult =
  | { readonly ok: true; readonly recording: Recording }
  | { readonly ok: false; readonly issues: readonly string[] };

/**
 * Validates one recording. Each issue is one line: the path of the bad value, then the message,
 * for example `entries[0].key: The key does not agree with the request. Record the scenario again`.
 */
export function parseRecording(input: unknown): RecordingParseResult {
  const result = RecordingSchema.safeParse(input);
  if (result.success) {
    const recording: Recording = result.data;
    return { ok: true, recording };
  }
  return {
    ok: false,
    issues: result.error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`),
  };
}

/** Gives a copy of one event that has only the fields of `LlmStreamEvent`, in a fixed sequence. */
export function normalizeLlmStreamEvent(event: LlmStreamEvent): LlmStreamEvent {
  switch (event.type) {
    case "token":
      return { type: "token", text: event.text };
    case "tool_call":
      return { type: "tool_call", id: event.id, name: event.name, argumentsJson: event.argumentsJson };
    case "done":
      return {
        type: "done",
        finishReason: event.finishReason,
        ...(event.usage !== undefined
          ? {
              usage: {
                promptTokens: event.usage.promptTokens,
                completionTokens: event.usage.completionTokens,
                ...(event.usage.queueTimeMs !== undefined ? { queueTimeMs: event.usage.queueTimeMs } : {}),
              },
            }
          : {}),
      };
  }
}

/**
 * Gives a copy of a recording that has only the known fields, in a fixed sequence. Thus two
 * record runs with equal data give equal files.
 */
export function normalizeRecording(recording: Recording): Recording {
  return {
    version: recording.version,
    scenarioId: recording.scenarioId,
    recordedAt: recording.recordedAt,
    ...(recording.provider !== undefined ? { provider: recording.provider } : {}),
    entries: recording.entries.map((entry) => ({
      key: entry.key,
      request: normalizeLlmRequest(entry.request),
      events: entry.events.map(normalizeLlmStreamEvent),
    })),
  };
}

function listLines(name: string, items: readonly unknown[], indent: number, comma: boolean): string[] {
  const pad = " ".repeat(indent);
  const end = comma ? "," : "";
  if (items.length === 0) {
    return [`${pad}${JSON.stringify(name)}: []${end}`];
  }
  return [
    `${pad}${JSON.stringify(name)}: [`,
    ...items.map((item, index) => `${pad}  ${JSON.stringify(item)}${index === items.length - 1 ? "" : ","}`),
    `${pad}]${end}`,
  ];
}

/**
 * Writes a recording as JSON text. Each message, each tool and each event is on one line, so a
 * `git diff` of two recordings shows the changed messages and events. The `provider` line is there
 * only if the recording names its provider.
 */
export function serializeRecording(recording: Recording): string {
  const normal = normalizeRecording(recording);
  const lines: string[] = [
    "{",
    `  "version": ${JSON.stringify(normal.version)},`,
    `  "scenarioId": ${JSON.stringify(normal.scenarioId)},`,
    `  "recordedAt": ${JSON.stringify(normal.recordedAt)},`,
    ...(normal.provider !== undefined ? [`  "provider": ${JSON.stringify(normal.provider)},`] : []),
  ];
  if (normal.entries.length === 0) {
    lines.push('  "entries": []');
  } else {
    lines.push('  "entries": [');
    normal.entries.forEach((entry, index) => {
      lines.push(
        "    {",
        `      "key": ${JSON.stringify(entry.key)},`,
        '      "request": {',
        `        "model": ${JSON.stringify(entry.request.model)},`,
        `        "toolChoice": ${JSON.stringify(entry.request.toolChoice)},`,
        ...listLines("messages", entry.request.messages, 8, true),
        ...listLines("tools", entry.request.tools, 8, false),
        "      },",
        ...listLines("events", entry.events, 6, false),
        index === normal.entries.length - 1 ? "    }" : "    },",
      );
    });
    lines.push("  ]");
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

/** Thrown when a recording file is not valid. `problems` has one line for each problem. */
export class RecordingFileError extends Error {
  readonly file: string;
  readonly problems: readonly string[];

  constructor(file: string, problems: readonly string[]) {
    super(`Recording problems in ${file} (${problems.length}):\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "RecordingFileError";
    this.file = file;
    this.problems = problems;
  }
}

/**
 * Gives the path of the recording file of one scenario. `scenarioFile` is the path of the scenario
 * file from the scenario directory (`LoadedScenario.file`), for example
 * `conversation/order-status-basic.json`. The recording has the same path below `recordingsDir`.
 */
export function recordingFileFor(scenarioFile: string, recordingsDir: string = DEFAULT_RECORDINGS_DIR): string {
  const parts = scenarioFile.split("/");
  if (path.isAbsolute(scenarioFile) || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`The scenario file path "${scenarioFile}" must be a path from the scenario directory`);
  }
  return path.join(recordingsDir, ...parts);
}

function isFileNotFound(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Reads one recording file. Gives `null` if the file does not exist.
 * Throws `RecordingFileError` if the text is not JSON, if the recording is not valid, or if the
 * file name is not `<scenarioId>.json`.
 */
export async function readRecording(file: string): Promise<Recording | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isFileNotFound(err)) {
      return null;
    }
    throw err;
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new RecordingFileError(file, [`not valid JSON (${err instanceof Error ? err.message : String(err)})`]);
  }

  const result = parseRecording(json);
  if (!result.ok) {
    throw new RecordingFileError(file, result.issues);
  }
  const { recording } = result;
  if (path.basename(file, ".json") !== recording.scenarioId) {
    throw new RecordingFileError(file, [
      `the file name must be "${recording.scenarioId}.json", because the scenarioId is "${recording.scenarioId}"`,
    ]);
  }
  return recording;
}

/**
 * Writes one recording file, and makes its directory if necessary. Throws `RecordingFileError`
 * and writes no file if the recording is not valid, or if the file name is not `<scenarioId>.json`.
 */
export async function writeRecording(file: string, recording: Recording): Promise<void> {
  const text = serializeRecording(recording);
  const result = parseRecording(JSON.parse(text));
  if (!result.ok) {
    throw new RecordingFileError(file, result.issues);
  }
  if (path.basename(file, ".json") !== recording.scenarioId) {
    throw new RecordingFileError(file, [
      `the file name must be "${recording.scenarioId}.json", because the scenarioId is "${recording.scenarioId}"`,
    ]);
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
}
