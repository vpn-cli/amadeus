import type { LlmAdapter, LlmStreamEvent } from "../adapters/types.js";
import type { TurnRepository } from "../db/repo.js";
import type { CallSummaryRepository } from "../db/summary-repo.js";
import type { Clock } from "../runtime/clock.js";
import type { TimerScheduler } from "../runtime/timers.js";
import type { TurnUsageRow } from "../usage/types.js";
import { parseSummaryReply } from "./parse.js";
import { buildSummaryRequest, hasUserTurn, SUMMARY_PROMPT_VERSION } from "./prompt.js";
import {
  SUMMARY_USAGE_TURN_ID,
  type CallSummaryFields,
  type CallSummaryReason,
  type CallSummaryRecord,
} from "./types.js";

/**
 * The call summarizer. After a call ends, it makes one background LLM request for the
 * session, and stores one row with the status "ok", "failed" or "skipped". Each request
 * has its own AbortSignal and a timeout. It is not a stage of a turn, so it uses no turn
 * signal and no scheduler of a session: runtime.close() cancels each timer of a session.
 */

export interface SummaryLog {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
}

export interface CallSummarizerOptions {
  readonly llm: LlmAdapter;
  readonly sessions: Pick<TurnRepository, "getSession" | "flushTurn">;
  readonly summaries: Pick<CallSummaryRepository, "insert" | "get">;
  readonly scheduler: Pick<TimerScheduler, "schedule">;
  readonly clock: Pick<Clock, "now" | "wallNow">;
  readonly timeoutMs: number;
  /** Default: no log. */
  readonly log?: SummaryLog;
}

type Outcome =
  | { readonly status: "ok"; readonly fields: CallSummaryFields }
  | { readonly status: "failed"; readonly reason: Exclude<CallSummaryReason, "no_user_turn"> };

type StoredOutcome =
  | Outcome
  | { readonly status: "skipped"; readonly reason: "no_user_turn" };

interface Usage {
  readonly promptTokens: number;
  readonly completionTokens: number;
}

/** One summary request for one session ID. Open from the call of llm.stream until its outcome. */
interface Job {
  readonly sessionId: string;
  readonly controller: AbortController;
  readonly startedAt: number;
  cancelTimeout: () => void;
  text: string;
  usage: Usage | null;
  done: boolean;
}

const NO_LOG: SummaryLog = { info: () => {}, warn: () => {} };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class CallSummarizer {
  readonly #llm: LlmAdapter;
  readonly #sessions: Pick<TurnRepository, "getSession" | "flushTurn">;
  readonly #summaries: Pick<CallSummaryRepository, "insert" | "get">;
  readonly #scheduler: Pick<TimerScheduler, "schedule">;
  readonly #clock: Pick<Clock, "now" | "wallNow">;
  readonly #timeoutMs: number;
  readonly #log: SummaryLog;
  readonly #jobs = new Map<string, Job>();
  readonly #idleWaiters = new Set<() => void>();
  #stopped = false;

  constructor(options: CallSummarizerOptions) {
    this.#llm = options.llm;
    this.#sessions = options.sessions;
    this.#summaries = options.summaries;
    this.#scheduler = options.scheduler;
    this.#clock = options.clock;
    this.#timeoutMs = options.timeoutMs;
    this.#log = options.log ?? NO_LOG;
  }

  /** The number of open jobs. */
  get openCount(): number {
    return this.#jobs.size;
  }

  /**
   * Starts the summary request of the session in the background. Never throws.
   * It makes no request when a job of the session is open, when the session has a
   * record, when the session is not known, when the call has no user turn, or after a stop.
   */
  schedule(sessionId: string): void {
    try {
      this.#schedule(sessionId);
    } catch (err) {
      this.#warn(sessionId, err, "call_summary_schedule_failed");
    }
  }

  /** Resolves when no job is open. Resolves at once if no job is open now. */
  whenIdle(): Promise<void> {
    if (this.#jobs.size === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.#idleWaiters.add(resolve);
    });
  }

  /**
   * Waits for the open jobs for a maximum of maxWaitMs. At the limit, each open job gets
   * the outcome "failed" / "shutdown". After the drain, schedule() starts no request.
   * Never rejects.
   */
  drain(maxWaitMs: number): Promise<void> {
    try {
      const limit = Number.isFinite(maxWaitMs) && maxWaitMs >= 0 ? maxWaitMs : 0;
      if (this.#jobs.size === 0) {
        this.#stopped = true;
        return Promise.resolve();
      }
      if (limit === 0) {
        this.#shutdownAll();
        this.#stopped = true;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        let ended = false;
        let cancelLimit: () => void = () => {};
        const end = (): void => {
          if (ended) {
            return;
          }
          ended = true;
          this.#idleWaiters.delete(end);
          cancelLimit();
          this.#stopped = true;
          resolve();
        };
        this.#idleWaiters.add(end);
        cancelLimit = this.#scheduler.schedule(limit, () => {
          this.#shutdownAll();
          end();
        });
      });
    } catch (err) {
      this.#log.warn({ err: errorMessage(err) }, "call_summary_drain_failed");
      this.#stopped = true;
      this.#shutdownAll();
      return Promise.resolve();
    }
  }

  /** Gives each open job the outcome "failed" / "shutdown". After a stop, schedule() starts no request. */
  stop(): void {
    this.#stopped = true;
    this.#shutdownAll();
  }

  #schedule(sessionId: string): void {
    if (this.#jobs.has(sessionId)) {
      return;
    }
    if (this.#summaries.get(sessionId) !== null) {
      return;
    }
    const saved = this.#sessions.getSession(sessionId);
    if (saved === null) {
      return;
    }
    const startedAt = this.#clock.now();
    if (!hasUserTurn(saved.transcript)) {
      this.#store(sessionId, { status: "skipped", reason: "no_user_turn" }, startedAt);
      return;
    }
    if (this.#stopped) {
      this.#store(sessionId, { status: "failed", reason: "shutdown" }, startedAt);
      return;
    }

    const request = buildSummaryRequest({
      transcript: saved.transcript,
      endReason: saved.session.end_reason,
    });
    const job: Job = {
      sessionId,
      controller: new AbortController(),
      startedAt,
      cancelTimeout: () => {},
      text: "",
      usage: null,
      done: false,
    };
    this.#jobs.set(sessionId, job);
    job.cancelTimeout = this.#scheduler.schedule(this.#timeoutMs, () => {
      this.#finish(job, { status: "failed", reason: "timeout" });
    });

    let events: AsyncIterable<LlmStreamEvent>;
    try {
      events = this.#llm.stream(request.messages, request.tools, job.controller.signal);
    } catch {
      this.#finish(job, { status: "failed", reason: "llm_error" });
      return;
    }
    void this.#read(job, events);
  }

  async #read(job: Job, events: AsyncIterable<LlmStreamEvent>): Promise<void> {
    try {
      for await (const event of events) {
        if (job.done) {
          return;
        }
        if (event.type === "token") {
          job.text += event.text;
        } else if (event.type === "done" && event.usage !== undefined) {
          job.usage = {
            promptTokens: event.usage.promptTokens,
            completionTokens: event.usage.completionTokens,
          };
        }
      }
      if (job.done) {
        return;
      }
      const parsed = parseSummaryReply(job.text);
      this.#finish(
        job,
        parsed.ok
          ? { status: "ok", fields: parsed.fields }
          : { status: "failed", reason: "invalid_reply" },
      );
    } catch {
      this.#finish(job, { status: "failed", reason: "llm_error" });
    }
  }

  #shutdownAll(): void {
    for (const job of [...this.#jobs.values()]) {
      this.#finish(job, { status: "failed", reason: "shutdown" });
    }
  }

  /** The outcome of a job. The first outcome wins. All steps run in one synchronous step. */
  #finish(job: Job, outcome: Outcome): void {
    if (job.done) {
      return;
    }
    job.done = true;
    try {
      job.cancelTimeout();
    } catch (err) {
      this.#warn(job.sessionId, err, "call_summary_timer_cancel_failed");
    }
    if (outcome.status === "failed" && (outcome.reason === "timeout" || outcome.reason === "shutdown")) {
      try {
        job.controller.abort();
      } catch (err) {
        this.#warn(job.sessionId, err, "call_summary_abort_failed");
      }
    }
    const stored = this.#insert(job.sessionId, outcome);
    this.#writeUsage(job);
    if (stored !== null) {
      this.#logDone(stored, job.startedAt);
    }
    if (this.#jobs.get(job.sessionId) === job) {
      this.#jobs.delete(job.sessionId);
    }
    if (this.#jobs.size === 0) {
      this.#notifyIdle();
    }
  }

  #notifyIdle(): void {
    const waiters = [...this.#idleWaiters];
    this.#idleWaiters.clear();
    for (const waiter of waiters) {
      waiter();
    }
  }

  /** Inserts the record and writes the log line. For a record with no request. */
  #store(sessionId: string, outcome: StoredOutcome, startedAt: number): void {
    const stored = this.#insert(sessionId, outcome);
    if (stored !== null) {
      this.#logDone(stored, startedAt);
    }
  }

  /** Inserts the record. Returns null and writes a warning if the repository throws. */
  #insert(sessionId: string, outcome: StoredOutcome): CallSummaryRecord | null {
    const common = {
      sessionId,
      model: this.#llm.model,
      promptVersion: SUMMARY_PROMPT_VERSION,
      createdAt: this.#clock.wallNow(),
    };
    const record: CallSummaryRecord =
      outcome.status === "ok"
        ? { ...common, status: "ok", fields: outcome.fields, reason: null }
        : { ...common, status: outcome.status, fields: null, reason: outcome.reason };
    try {
      this.#summaries.insert(record);
    } catch (err) {
      this.#warn(sessionId, err, "call_summary_store_failed");
      return null;
    }
    return record;
  }

  /** The log line of a stored record. It holds no transcript text and no summary text. */
  #logDone(record: CallSummaryRecord, startedAt: number): void {
    try {
      this.#log.info(
        {
          sessionId: record.sessionId,
          status: record.status,
          reason: record.reason,
          model: record.model,
          prompt_version: record.promptVersion,
          duration_ms: this.#clock.now() - startedAt,
        },
        "call_summary_done",
      );
    } catch {
      // A failing log must not break the summary.
    }
  }

  /** Writes exactly one usage row for the request of the job, with turn ID 0. */
  #writeUsage(job: Job): void {
    const row: TurnUsageRow = {
      turnId: SUMMARY_USAGE_TURN_ID,
      stage: "llm",
      adapter: this.#llm.name,
      model: this.#llm.model,
      sttAudioMs: 0,
      llmPromptTokens: job.usage?.promptTokens ?? 0,
      llmCompletionTokens: job.usage?.completionTokens ?? 0,
      llmRequests: 1,
      llmRequestsWithoutUsage: job.usage === null ? 1 : 0,
      ttsChars: 0,
    };
    try {
      this.#sessions.flushTurn({ sessionId: job.sessionId, usage: [row] });
    } catch (err) {
      this.#warn(job.sessionId, err, "call_summary_usage_failed");
    }
  }

  #warn(sessionId: string, err: unknown, message: string): void {
    try {
      this.#log.warn({ sessionId, err: errorMessage(err) }, message);
    } catch {
      // A failing log must not break the summary.
    }
  }
}
