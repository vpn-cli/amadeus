import type { LlmMessage, LlmStreamEvent, ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { isCutReply } from "@amadeus/server/src/pipeline/cut-reply.js";
import { z } from "zod";
import { LlmMessageSchema, type RecordingEntry, ToolDefinitionSchema } from "../replay/recording-store.js";
import { formatIssuePath, ScenarioIdSchema } from "../scenario.js";
import type { ToolCallRecord, ToolResultRecord } from "../turn-result.js";
import { parseToolArguments } from "../runner/llm-tap.js";
import { checkTeacher } from "./teacher.js";

/** The record of one dialog that `finetune generate` writes and `finetune build` reads. */

export const DIALOG_RECORD_VERSION = 1 as const;

/** The behaviors of the training personas. Each one is a folder of the persona directory. */
export const BEHAVIORS = [
  "order-status",
  "missing-order-id",
  "unknown-order",
  "help-search",
  "cancel-confirmed",
  "cancel-refused",
  "no-tool",
  "goodbye",
] as const;
export type Behavior = (typeof BEHAVIORS)[number];

export function isBehavior(value: string): value is Behavior {
  return BEHAVIORS.some((behavior) => behavior === value);
}

/** The source of a dialog that a person or a coding agent wrote for a test. It is never training data. */
export const FIXTURE_SOURCE = "fixture" as const;

const ModelSourceSchema = z
  .object({
    teacherProvider: z.string().min(1),
    teacherModel: z.string().min(1),
    teacherLicence: z.string().min(1),
    callerProvider: z.string().min(1),
    callerModel: z.string().min(1),
    callerLicence: z.string().min(1),
    /** The time of the run, as an ISO date and time with a UTC offset. */
    date: z.iso.datetime({ offset: true }),
  })
  .strict();

export type ModelSource = z.infer<typeof ModelSourceSchema>;

export const DialogRecordSchema = z
  .object({
    version: z.literal(DIALOG_RECORD_VERSION),
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    personaId: ScenarioIdSchema,
    behavior: z.enum(BEHAVIORS),
    sample: z.number().int().min(1),
    source: z.union([z.literal(FIXTURE_SOURCE), ModelSourceSchema]),
    promptVersion: z.string().min(1),
    toolSchemaVersion: z.string().min(1),
    end: z.enum(["caller_done", "turn_maximum"]),
    tools: z.array(ToolDefinitionSchema).min(1),
    messages: z.array(LlmMessageSchema).min(3),
  })
  .strict()
  .refine((record) => record.id === dialogId(record.personaId, record.sample), {
    path: ["id"],
    message: "The id must be <personaId>-s<sample>",
  });

type ParsedDialogRecord = z.infer<typeof DialogRecordSchema>;
export interface DialogRecord extends Omit<ParsedDialogRecord, "tools" | "messages"> {
  readonly tools: readonly ToolDefinition[];
  /** The full call: the system prompt, then the context line, the user text and the replies of each turn. */
  readonly messages: readonly LlmMessage[];
}

export function dialogId(personaId: string, sample: number): string {
  return `${personaId}-s${sample}`;
}

export type DialogParseResult =
  | { readonly ok: true; readonly record: DialogRecord }
  | { readonly ok: false; readonly reason: string };

/** Validates one record. The reason is one line with the first problem. */
export function parseDialogRecord(input: unknown): DialogParseResult {
  const result = DialogRecordSchema.safeParse(input);
  if (result.success) {
    return { ok: true, record: result.data };
  }
  const issue = result.error.issues[0];
  return {
    ok: false,
    reason: issue === undefined ? "The record is not valid." : `${formatIssuePath(issue.path)}: ${issue.message}`,
  };
}

export interface SourceProblem {
  readonly cause: "fixture" | "no_source" | "model_refused";
  /** One line that names the rule. */
  readonly reason: string;
}

/**
 * Applies the source rules to raw record data, before the format check. Gives `null` if the dialog can
 * be training data.
 */
export function sourceProblem(input: unknown): SourceProblem | null {
  const source = typeof input === "object" && input !== null ? (input as { source?: unknown }).source : undefined;
  if (source === FIXTURE_SOURCE) {
    return {
      cause: "fixture",
      reason: "The source is fixture: the terms of coding assistants limit the use of their output to train models.",
    };
  }
  const parsed = ModelSourceSchema.safeParse(source);
  if (!parsed.success) {
    return { cause: "no_source", reason: "The record has no complete source fields, so its licence is not known." };
  }
  const { data } = parsed;
  const teacher = checkTeacher({
    provider: data.teacherProvider,
    model: data.teacherModel,
    licence: data.teacherLicence,
  });
  if (!teacher.allowed) {
    return { cause: "model_refused", reason: teacher.reason };
  }
  const caller = checkTeacher({ provider: data.callerProvider, model: data.callerModel, licence: data.callerLicence });
  return caller.allowed
    ? null
    : { cause: "model_refused", reason: `The caller model writes the user text. ${caller.reason}` };
}

export type AssembleResult =
  | { readonly ok: true; readonly messages: readonly LlmMessage[]; readonly tools: readonly ToolDefinition[] }
  | { readonly ok: false; readonly reason: string };

function textOf(events: readonly LlmStreamEvent[]): string {
  return events.map((event) => (event.type === "token" ? event.text : "")).join("");
}

/**
 * Makes one message list from the LLM requests of a call. `entries` holds only the requests of the
 * agent, in sequence. `userTexts` has the user text of each turn.
 *
 * The runtime limits the history of a request, so the last request does not always hold the full
 * call. Thus the function takes the messages of each turn from the last request of that turn: the
 * context line, the user message, the tool calls and the tool results. It then adds the final reply.
 */
export function assembleDialog(
  entries: readonly Pick<RecordingEntry, "key" | "request" | "events">[],
  userTexts: readonly string[],
): AssembleResult {
  const turns: Pick<RecordingEntry, "key" | "request" | "events">[] = [];
  let previousKey: string | null = null;
  for (const entry of entries) {
    // Rule G34 sends an equal request again after a cut reply. It is the same turn.
    if (entry.request.messages.at(-1)?.role === "user" && entry.key !== previousKey) {
      turns.push(entry);
    } else if (turns.length > 0) {
      turns[turns.length - 1] = entry;
    }
    previousKey = entry.key;
  }
  if (turns.length === 0 || turns.length !== userTexts.length) {
    return { ok: false, reason: `The call has ${userTexts.length} turns, but the requests show ${turns.length}.` };
  }

  const messages: LlmMessage[] = [];
  for (const [index, entry] of turns.entries()) {
    const label = `Turn ${index + 1}`;
    const { messages: sent } = entry.request;
    const userIndex = sent.findLastIndex((message) => message.role === "user");
    if (sent[userIndex]?.content !== userTexts[index]) {
      return { ok: false, reason: `${label}: the request does not hold the user text of the turn.` };
    }
    const done = entry.events.at(-1);
    const text = textOf(entry.events).trim();
    if (done?.type !== "done" || done.finishReason !== "stop" || text === "" || isCutReply(text)) {
      return { ok: false, reason: `${label}: the final reply is not complete.` };
    }
    if (index === 0) {
      const system = sent[0];
      if (system?.role !== "system") {
        return { ok: false, reason: `${label}: the request has no system prompt.` };
      }
      messages.push(system);
    }
    const context = sent[userIndex - 1];
    if (context?.role === "system" && userIndex - 1 > 0) {
      messages.push(context);
    }
    messages.push(...sent.slice(userIndex), { role: "assistant", content: text });
  }
  return { ok: true, messages, tools: turns[0]?.request.tools ?? [] };
}

/** One turn of a dialog, in the form that the graders read. */
export interface DialogTurn {
  readonly user: string;
  /** The text of all assistant messages of the turn. */
  readonly reply: string;
  /** The text of the last assistant message of the turn. The confirmation rule reads it. */
  readonly finalReply: string;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly toolResults: readonly ToolResultRecord[];
}

function resultIsOk(content: string): boolean {
  try {
    const value = JSON.parse(content) as unknown;
    return typeof value === "object" && value !== null && !("error" in value);
  } catch {
    return false;
  }
}

/** Divides the messages of a dialog into its turns. */
export function dialogTurns(messages: readonly LlmMessage[]): readonly DialogTurn[] {
  const groups: LlmMessage[][] = [];
  for (const message of messages) {
    if (message.role === "user") {
      groups.push([message]);
    } else {
      groups.at(-1)?.push(message);
    }
  }
  return groups.map((group) => {
    const replies = group.flatMap((message) =>
      message.role === "assistant" && (message.content ?? "").trim() !== "" ? [(message.content ?? "").trim()] : [],
    );
    const calls = group.flatMap((message) => message.tool_calls ?? []);
    return {
      user: group[0]?.content ?? "",
      reply: replies.join(" "),
      finalReply: replies.at(-1) ?? "",
      toolCalls: calls.map((call) => ({ name: call.name, args: parseToolArguments(call.argumentsJson) })),
      toolResults: group.flatMap((message) => {
        const call = calls.find(({ id }) => message.role === "tool" && id === message.tool_call_id);
        return call === undefined
          ? []
          : [
              {
                name: call.name,
                args: parseToolArguments(call.argumentsJson),
                resultJson: message.content ?? "",
                ok: resultIsOk(message.content ?? ""),
              },
            ];
      }),
    };
  });
}
