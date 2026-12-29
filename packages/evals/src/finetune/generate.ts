import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { AdapterError, type LlmAdapter, type LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { isGoodbyeOnly } from "@amadeus/server/src/pipeline/closing-turn.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import type { SessionConfig } from "@amadeus/server/src/session/types.js";
import { recordCallerCall, type RecordCallerCallResult } from "../caller/record-replay.js";
import {
  pacedAdapter,
  RECORD_RATE_LIMIT_MAX_RETRIES,
  type RecordSleep,
  realRecordSleep,
  RequestPacer,
} from "../record/request-pacing.js";
import type { LlmStreamWithMeta } from "../replay/replay-llm.js";
import type { EvalPacing } from "../runner/run-scenario.js";
import { resolveToolProfile } from "../runner/tool-profile.js";
import type { TrainingPersona } from "./personas.js";
import {
  assembleDialog,
  DIALOG_RECORD_VERSION,
  dialogId,
  type DialogRecord,
  type ModelSource,
  parseDialogRecord,
} from "./record.js";

/**
 * The data run of `finetune generate`. A simulated caller speaks with the agent, and a teacher model
 * plays the agent with the full voice-v4 prompt and all tools. The run writes one record for each
 * complete dialog, directly after the dialog, so a second run continues where the first run stopped.
 */

export const TRAINING_TOOLS = { helpSearch: true, actionTool: true } as const;
export const TEACHER_PROMPT_VERSION = "voice-v4" as const;

/** After this number of incomplete dialogs in sequence, the run stops. */
export const MAX_CONSECUTIVE_INCOMPLETE = 3;

/** A teacher can think for a long time, so its limits are longer than the limits of a live call. */
const TEACHER_FIRST_TOKEN_MS = 60_000;
const TEACHER_BUDGET_MS = 120_000;
const TEACHER_MAX_TURN_MS = 400_000;
const TEACHER_MAX_CALL_MS = 7_200_000;

export interface DialogJob {
  readonly training: TrainingPersona;
  readonly sample: number;
  readonly id: string;
  readonly file: string;
}

export interface DialogPlan {
  /** The dialogs with a valid record file. The run skips them. */
  readonly done: number;
  readonly jobs: readonly DialogJob[];
}

/** The record file of a dialog: `<out>/<behavior>/<id>.json`. */
export function dialogFileFor(outDir: string, behavior: string, id: string): string {
  return path.join(outDir, behavior, `${id}.json`);
}

/** The list of the dialogs that were not complete, one ID in each line. It is not a record file. */
function incompleteFileFor(outDir: string): string {
  return path.join(outDir, "incomplete.txt");
}

async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function hasRecord(file: string, id: string): Promise<boolean> {
  const text = await readIfPresent(file);
  if (text === null) {
    return false;
  }
  try {
    const parsed = parseDialogRecord(JSON.parse(text));
    return parsed.ok && parsed.record.id === id;
  } catch {
    return false;
  }
}

/**
 * Lists the dialogs that have no valid record. Sample 1 of each persona comes before sample 2, so a
 * run that stops early has all behaviors. The dialogs that were not complete in an earlier run come
 * last: thus the same bad dialogs cannot stop each new run at its start. `limit` is the maximum number of jobs.
 */
export async function planDialogs(options: {
  readonly personas: readonly TrainingPersona[];
  readonly samples: number;
  readonly outDir: string;
  readonly limit?: number | undefined;
}): Promise<DialogPlan> {
  const failedIds = new Set((await readIfPresent(incompleteFileFor(options.outDir)))?.split(/\r?\n/) ?? []);
  const fresh: DialogJob[] = [];
  const failed: DialogJob[] = [];
  let done = 0;
  for (let sample = 1; sample <= options.samples; sample += 1) {
    for (const training of options.personas) {
      const id = dialogId(training.persona.id, sample);
      const file = dialogFileFor(options.outDir, training.behavior, id);
      if (await hasRecord(file, id)) {
        done += 1;
      } else {
        (failedIds.has(id) ? failed : fresh).push({ training, sample, id, file });
      }
    }
  }
  const jobs = [...fresh, ...failed];
  return { done, jobs: options.limit === undefined ? jobs : jobs.slice(0, options.limit) };
}

const DAILY_LIMIT_TEXT = /per day|daily|\b[RT]PD\b/i;

/** True for an HTTP 429 error whose text names a limit per day. A wait of some seconds does not help. */
export function isDailyLimit(error: unknown): error is AdapterError {
  return error instanceof AdapterError && error.statusCode === 429 && DAILY_LIMIT_TEXT.test(error.message);
}

/** The daily limit of one run. After the first daily-limit error, no adapter of the run sends a request. */
class DailyLimitGuard {
  message: string | null = null;

  wrap(inner: LlmAdapter): LlmAdapter {
    const stream: LlmStreamWithMeta = (messages, tools, signal, meta) =>
      this.#guard(() => (inner.stream as LlmStreamWithMeta).call(inner, messages, tools, signal, meta));
    return { name: inner.name, model: inner.model, stream };
  }

  async *#guard(start: () => AsyncIterable<LlmStreamEvent>): AsyncGenerator<LlmStreamEvent> {
    if (this.message !== null) {
      throw this.#error();
    }
    try {
      yield* start();
    } catch (error) {
      if (!isDailyLimit(error)) {
        throw error;
      }
      this.message = error.message;
      throw this.#error();
    }
  }

  /** The error has no status code, so `pacedAdapter` does not send the request again. */
  #error(): AdapterError {
    return new AdapterError({
      stage: "llm",
      code: "llm_rate_limit",
      message: `Daily limit: ${this.message ?? ""}`,
      retryable: false,
    });
  }
}

/** The session config of a data run: one model, and longer limits. */
export function teacherSessionConfig(model: string): SessionConfig {
  const known = DEFAULT_SESSION_CONFIG.llmModels.find((entry) => entry.model === model);
  const template = known ?? DEFAULT_SESSION_CONFIG.llmModels[0];
  if (template === undefined) {
    throw new Error("The session config has no model.");
  }
  return {
    ...DEFAULT_SESSION_CONFIG,
    llmFirstTokenMs: TEACHER_FIRST_TOKEN_MS,
    llmBudgetMs: TEACHER_BUDGET_MS,
    maxCallMs: TEACHER_MAX_CALL_MS,
    llmModels: [{ ...template, model }],
  };
}

export interface DialogOutcome {
  readonly id: string;
  readonly status: "written" | "incomplete";
  readonly problems: readonly string[];
}

export interface GenerateResult {
  readonly written: number;
  readonly incomplete: number;
  /** The number of jobs that did not start. */
  readonly notStarted: number;
  /** Why the run stopped before its last job. `null` if all jobs ran. */
  readonly stop: { readonly kind: "daily_limit" | "incomplete"; readonly message: string } | null;
}

export interface GenerateOptions {
  readonly outDir: string;
  readonly jobs: readonly DialogJob[];
  readonly teacher: LlmAdapter;
  readonly caller: LlmAdapter;
  readonly source: Omit<ModelSource, "date">;
  /** The time of one dialog, as an ISO date and time. */
  readonly now: () => string;
  /** The minimum time between 2 requests to a hosted provider, in milliseconds. A local model has no wait. */
  readonly minRequestIntervalMs: number;
  readonly pacing?: EvalPacing;
  readonly sleep?: RecordSleep;
  readonly clock?: () => number;
  readonly onDialog?: (outcome: DialogOutcome) => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toRecord(
  job: DialogJob,
  recorded: RecordCallerCallResult,
  source: ModelSource,
): { readonly record: DialogRecord } | { readonly problems: readonly string[] } {
  if (recorded.recording === null) {
    return { problems: recorded.problems };
  }
  const { end } = recorded.run;
  if (end !== "caller_done" && end !== "turn_maximum") {
    return { problems: recorded.run.problems };
  }
  const userTexts = recorded.run.turns.map((turn) => turn.user);
  // Rule G30: a goodbye-only turn gets a clip and no LLM request, so it has no teacher reply.
  const last = userTexts.at(-1);
  if (last !== undefined && isGoodbyeOnly(last)) {
    userTexts.pop();
  }
  const dialog = assembleDialog(
    recorded.recording.entries.filter((entry) => entry.request.model === source.teacherModel),
    userTexts,
  );
  if (!dialog.ok) {
    return { problems: [dialog.reason] };
  }
  const profile = resolveToolProfile(TRAINING_TOOLS, TEACHER_PROMPT_VERSION);
  const parsed = parseDialogRecord({
    version: DIALOG_RECORD_VERSION,
    id: job.id,
    personaId: job.training.persona.id,
    behavior: job.training.behavior,
    sample: job.sample,
    source,
    promptVersion: profile.promptVersion,
    toolSchemaVersion: profile.toolSchemaVersion,
    end,
    tools: dialog.tools,
    messages: dialog.messages,
  });
  return parsed.ok ? { record: parsed.record } : { problems: [parsed.reason] };
}

/** Runs the jobs in sequence. It writes a file only for a complete dialog. */
export async function generateDialogs(options: GenerateOptions): Promise<GenerateResult> {
  const guard = new DailyLimitGuard();
  const pacer = new RequestPacer({
    now: options.clock ?? (() => performance.now()),
    sleep: options.sleep ?? realRecordSleep,
    minRequestIntervalMs: options.minRequestIntervalMs,
  });
  const prepare = (adapter: LlmAdapter, provider: string): LlmAdapter =>
    provider === "local"
      ? adapter
      : pacedAdapter(guard.wrap(adapter), {
          pacer,
          maxRateLimitRetries: RECORD_RATE_LIMIT_MAX_RETRIES,
          onRequest: () => {},
        });
  const teacher = prepare(options.teacher, options.source.teacherProvider);
  const caller = prepare(options.caller, options.source.callerProvider);
  const config = teacherSessionConfig(options.source.teacherModel);

  let written = 0;
  let incomplete = 0;
  let consecutive = 0;
  const result = (stop: GenerateResult["stop"]): GenerateResult => ({
    written,
    incomplete,
    notStarted: options.jobs.length - written - incomplete,
    stop,
  });

  for (const job of options.jobs) {
    const date = options.now();
    let outcome: ReturnType<typeof toRecord>;
    try {
      const recorded = await recordCallerCall(job.training.persona, {
        llmAdapters: [teacher],
        callerAdapter: caller,
        config,
        pacing: options.pacing ?? "real",
        realNow: pacer.sessionNow,
        maxTurnMs: TEACHER_MAX_TURN_MS,
        promptVersion: TEACHER_PROMPT_VERSION,
        tools: TRAINING_TOOLS,
        recordedAt: date,
        stopAfterIncompleteStream: true,
      });
      outcome = toRecord(job, recorded, { ...options.source, date });
    } catch (err) {
      outcome = { problems: [errorText(err)] };
    }

    if ("record" in outcome) {
      // A write error is not a problem of the dialog: it stops the run.
      await mkdir(path.dirname(job.file), { recursive: true });
      await writeFile(job.file, `${JSON.stringify(outcome.record, null, 2)}\n`, "utf8");
      written += 1;
      consecutive = 0;
      options.onDialog?.({ id: job.id, status: "written", problems: [] });
      continue;
    }
    if (guard.message === null) {
      // A daily limit is not a problem of the dialog, so the dialog keeps its place in the plan.
      await mkdir(options.outDir, { recursive: true });
      await appendFile(incompleteFileFor(options.outDir), `${job.id}\n`, "utf8");
    }
    incomplete += 1;
    consecutive += 1;
    options.onDialog?.({ id: job.id, status: "incomplete", problems: outcome.problems });
    if (guard.message !== null) {
      return result({ kind: "daily_limit", message: guard.message });
    }
    if (consecutive >= MAX_CONSECUTIVE_INCOMPLETE) {
      return result({ kind: "incomplete", message: `${consecutive} dialogs in sequence are not complete.` });
    }
  }
  return result(null);
}
