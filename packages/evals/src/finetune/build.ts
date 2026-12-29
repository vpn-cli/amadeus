import { createHash } from "node:crypto";
import type { LlmMessage } from "@amadeus/server/src/adapters/types.js";
import type { Persona } from "../caller/persona.js";
import { gradeCall } from "../caller/grade-call.js";
import { canonicalJson } from "../canonical-json.js";
import { gradeTurn } from "../graders/grade.js";
import { countWords, normalizeForSearch } from "../graders/text.js";
import type { JudgeInput } from "../judge/prompt.js";
import { parseToolArguments } from "../runner/llm-tap.js";
import type { Scenario, ScenarioCheck } from "../scenario.js";
import type { TrainingPersona } from "./personas.js";
import { dialogTurns, type DialogRecord, type ModelSource, parseDialogRecord, sourceProblem } from "./record.js";
import { STUDENT_SYSTEM_PROMPT } from "./student-prompt.js";
import { type DatasetMessage, type DatasetRow, rowProblem } from "./validate.js";

/**
 * Makes the training rows from the dialog records. The project graders decide which dialogs stay.
 * This module does no I/O. The optional judge is a function that the caller gives.
 */

export const DROP_CAUSES = {
  fixture: "The source is fixture",
  no_source: "No source fields",
  model_refused: "A model that is not in the allow-list",
  bad_record: "The record is not valid",
  unknown_persona: "No training persona for the record",
  eval_text: "A user text of an eval scenario",
  call_grade: "The call grader did not give completed",
  turn_check: "A turn check failed",
  judge: "The LLM judge did not give faithful",
  duplicate: "The same dialog is there two times",
} as const;
export type DropCause = keyof typeof DROP_CAUSES;

export interface RecordFile {
  readonly file: string;
  /** The parsed JSON of the file. `undefined` if the file is not JSON. */
  readonly value: unknown;
}

export interface DroppedDialog {
  readonly file: string;
  readonly cause: DropCause;
  readonly reason: string;
}

export interface KeptDialog {
  readonly record: DialogRecord;
  readonly source: ModelSource;
  readonly row: DatasetRow;
}

/** The checks of each turn. The scenario checks need an expected value, so they are not here. */
const TURN_CHECKS: readonly ScenarioCheck[] = [
  { type: "no_claimed_check" },
  { type: "no_markdown" },
  { type: "no_unconfirmed_cancel" },
];

/** A user text with fewer words (for example "Yes.") is too common to show that a dialog is an eval dialog. */
export const EVAL_TEXT_MIN_WORDS = 4;

/** The hash of a user text with no difference for case, punctuation and white space. */
export function userTextHash(texts: readonly string[]): string {
  const normal = texts.map((text) =>
    normalizeForSearch(text)
      .replace(/[^\p{L}\p{N}\s]/gu, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
  return createHash("sha256").update(normal.join("\n"), "utf8").digest("hex");
}

/** The hashes of the eval scenarios: each user text of 4 or more words, and all user texts of a scenario together. */
export function evalTextHashes(scenarios: readonly Pick<Scenario, "turns">[]): ReadonlySet<string> {
  const hashes = new Set<string>();
  for (const { turns } of scenarios) {
    const texts = turns.map((turn) => turn.user);
    hashes.add(userTextHash(texts));
    texts.filter((text) => countWords(text) >= EVAL_TEXT_MIN_WORDS).forEach((text) => hashes.add(userTextHash([text])));
  }
  return hashes;
}

function matchesEvalText(users: readonly string[], hashes: ReadonlySet<string>): boolean {
  return (
    hashes.has(userTextHash(users)) ||
    users.some((text) => countWords(text) >= EVAL_TEXT_MIN_WORDS && hashes.has(userTextHash([text])))
  );
}

function toDatasetMessage(message: LlmMessage, names: ReadonlyMap<string, string>): DatasetMessage {
  const content = message.content ?? "";
  switch (message.role) {
    case "system":
    case "user":
      return { role: message.role, content };
    case "tool":
      return {
        role: "tool",
        tool_call_id: message.tool_call_id ?? "",
        name: names.get(message.tool_call_id ?? "") ?? "",
        content,
      };
    case "assistant":
      return {
        role: "assistant",
        content,
        ...(message.tool_calls === undefined
          ? {}
          : {
              tool_calls: message.tool_calls.map((call) => ({
                id: call.id,
                type: "function" as const,
                function: { name: call.name, arguments: { ...parseToolArguments(call.argumentsJson) } },
              })),
            }),
      };
  }
}

/** Makes one row: the student prompt in the place of the full prompt, and the tool schemas with no change. */
export function toDatasetRow(record: Pick<DialogRecord, "messages" | "tools">): DatasetRow {
  const names = new Map(
    record.messages.flatMap((message) => (message.tool_calls ?? []).map((call) => [call.id, call.name] as const)),
  );
  return {
    messages: record.messages.map((message, index) =>
      index === 0 ? { role: "system", content: STUDENT_SYSTEM_PROMPT } : toDatasetMessage(message, names),
    ),
    tools: record.tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: { ...tool.parametersJsonSchema } },
    })),
  };
}

/** Gives the first deterministic problem of a dialog, or `null`. */
function gradeProblem(
  persona: Persona,
  record: DialogRecord,
): { readonly cause: "call_grade" | "turn_check"; readonly reason: string } | null {
  const turns = dialogTurns(record.messages);
  const grade = gradeCall(persona, { turns, problems: [] });
  if (grade.outcome !== "completed") {
    return { cause: "call_grade", reason: grade.detail };
  }
  for (const [index, turn] of turns.entries()) {
    const failed = gradeTurn(
      TURN_CHECKS,
      { reply: turn.reply, toolCalls: turn.toolCalls },
      { user: turn.user, previousReply: turns[index - 1]?.finalReply ?? null, toolResults: turn.toolResults },
    ).find((outcome) => !outcome.pass);
    if (failed !== undefined) {
      return { cause: "turn_check", reason: `Turn ${index + 1}: ${failed.detail}` };
    }
  }
  return null;
}

/** The judge input of each turn with a tool result. The judge has no reference for the other turns. */
function judgeInputs(record: DialogRecord): readonly JudgeInput[] {
  const turns = dialogTurns(record.messages);
  return turns.flatMap((turn, index) =>
    turn.toolResults.length === 0
      ? []
      : [
          {
            user: turn.user,
            reply: turn.reply,
            toolResults: turn.toolResults,
            earlierToolResults: turns.slice(0, index).flatMap((earlier) => earlier.toolResults),
          },
        ],
  );
}

export interface SelectOptions {
  readonly files: readonly RecordFile[];
  readonly personas: readonly TrainingPersona[];
  readonly evalHashes: ReadonlySet<string>;
  /** Gives `null` for a faithful reply, else the reason to drop the dialog. */
  readonly judge?: ((input: JudgeInput) => Promise<string | null>) | undefined;
}

export interface Selection {
  readonly kept: readonly KeptDialog[];
  readonly dropped: readonly DroppedDialog[];
}

/** Applies the rules to each record, in the sequence of the files. The first rule that fails gives the cause. */
export async function selectDialogs(options: SelectOptions): Promise<Selection> {
  const personas = new Map(options.personas.map((entry) => [entry.persona.id, entry]));
  const kept: KeptDialog[] = [];
  const dropped: DroppedDialog[] = [];
  const seen = new Set<string>();

  for (const { file, value } of options.files) {
    const drop = (cause: DropCause, reason: string): void => {
      dropped.push({ file, cause, reason });
    };
    if (typeof value !== "object" || value === null) {
      drop("bad_record", "The file is not a JSON object.");
      continue;
    }
    const source = sourceProblem(value);
    if (source !== null) {
      drop(source.cause, source.reason);
      continue;
    }
    const parsed = parseDialogRecord(value);
    if (!parsed.ok) {
      drop("bad_record", parsed.reason);
      continue;
    }
    const { record } = parsed;
    if (record.source === "fixture") {
      continue; // sourceProblem dropped it. This line gives TypeScript the source type.
    }
    const row = toDatasetRow(record);
    const badCall = record.messages
      .flatMap((message) => message.tool_calls ?? [])
      .find((call) => Object.keys(parseToolArguments(call.argumentsJson)).length === 0);
    const rowFault = badCall === undefined ? rowProblem(row) : `the arguments of tool call ${badCall.id} are not a JSON object with data`;
    if (rowFault !== null) {
      drop("bad_record", rowFault);
      continue;
    }
    const training = personas.get(record.personaId);
    if (training === undefined || training.behavior !== record.behavior) {
      drop("unknown_persona", `No training persona ${record.personaId} with the behavior ${record.behavior}.`);
      continue;
    }
    const turns = dialogTurns(record.messages);
    const users = turns.map((turn) => turn.user);
    if (matchesEvalText(users, options.evalHashes)) {
      drop("eval_text", "A user text is equal to a user text of an eval scenario.");
      continue;
    }
    const problem = gradeProblem(training.persona, record);
    if (problem !== null) {
      drop(problem.cause, problem.reason);
      continue;
    }
    // The tool call IDs are random, so they are not in the key.
    const key = canonicalJson(turns.map(({ user, reply, toolCalls }) => ({ user, reply, toolCalls })));
    if (seen.has(key)) {
      drop("duplicate", "An earlier record has the same user texts, replies and tool calls.");
      continue;
    }
    if (options.judge !== undefined) {
      let reason: string | null = null;
      for (const input of judgeInputs(record)) {
        reason = await options.judge(input);
        if (reason !== null) {
          break;
        }
      }
      if (reason !== null) {
        drop("judge", reason);
        continue;
      }
    }
    seen.add(key);
    kept.push({ record, source: record.source, row });
  }
  return { kept, dropped };
}

export const DEFAULT_SPLIT_SEED = 20261229;
export const VALIDATION_SHARE = 0.15;

export interface DatasetSplit {
  readonly train: readonly KeptDialog[];
  readonly validation: readonly KeptDialog[];
}

/**
 * Divides the dialogs by persona, so no persona is in the two parts. The seed and the persona ID give
 * the sequence of the personas, so the same input always gives the same parts. If there are 2 or more
 * personas, each part has 1 or more personas.
 */
export function splitByPersona(dialogs: readonly KeptDialog[], seed: number): DatasetSplit {
  const rank = (id: string): string => createHash("sha256").update(`${seed}:${id}`, "utf8").digest("hex");
  const ids = [...new Set(dialogs.map(({ record }) => record.personaId))].sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
  const count = ids.length < 2 ? 0 : Math.max(1, Math.round(ids.length * VALIDATION_SHARE));
  const validationIds = new Set(ids.slice(0, count));
  return {
    train: dialogs.filter(({ record }) => !validationIds.has(record.personaId)),
    validation: dialogs.filter(({ record }) => validationIds.has(record.personaId)),
  };
}

/** The JSONL text of the rows. */
export function toJsonl(dialogs: readonly KeptDialog[]): string {
  return dialogs.map(({ row }) => `${JSON.stringify(row)}\n`).join("");
}
