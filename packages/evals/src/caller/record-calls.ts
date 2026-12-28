import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { SessionConfig } from "@amadeus/server/src/session/types.js";
import type { EvalLlmProvider } from "../llm-provider.js";
import { readRecording, RecordingFileError, recordingProviderOf, writeRecording } from "../replay/recording-store.js";
import { RECORD_MAX_CONSECUTIVE_INCOMPLETE, RECORD_TURN_DELAY_MS } from "../record/record-suite.js";
import {
  pacedAdapter,
  RECORD_RATE_LIMIT_MAX_RETRIES,
  type RecordSleep,
  realRecordSleep,
  RequestPacer,
} from "../record/request-pacing.js";
import type { EvalPacing } from "../runner/run-scenario.js";
import type { LoadedPersona } from "./persona-loader.js";
import { callerRecordingFileFor, recordCallerCall, type RecordCallerCallResult } from "./record-replay.js";

/**
 * The record run of the simulated caller (`pnpm eval record --caller --live`). It follows the
 * pattern of ../record/record-suite.ts: the calls run in sequence, one at a time, and each complete
 * recording is written directly after its call. It uses the request pacing of
 * ../record/request-pacing.ts for the requests of the caller model and of the agent model.
 */

/**
 * The result of one call of a record run.
 * - `recorded`: all streams of the caller and of the agent are complete, and the file is written.
 *   A call with a caller output that is not valid is also `recorded`: its replay gives the
 *   result `not_graded` (`call_problem`), so the report shows the problem.
 * - `incomplete`: one or more streams are not complete, or the run of the call stopped. No file is written.
 * - `not_started`: the record run stopped before this call.
 */
export type RecordedCallerCallStatus = "recorded" | "incomplete" | "not_started";

export interface RecordedCallerCall {
  readonly id: string;
  /** The persona file, relative to the persona directory. */
  readonly file: string;
  readonly status: RecordedCallerCallStatus;
  /** The path of the caller recording that the run wrote. `null` if the run wrote no file. */
  readonly recordingFile: string | null;
  /** The number of requests that got to the caller adapter. Each retry after a rate-limit error is also a request. */
  readonly callerRequests: number;
  /** The number of requests that got to the agent adapters. Each retry after a rate-limit error is also a request. */
  readonly agentRequests: number;
  /** One line for each problem. `[]` for a recorded call and for a call that did not start. */
  readonly problems: readonly string[];
}

export interface RecordCallerCallsOptions {
  /** The personas to record, in the sequence of the run. */
  readonly personas: readonly LoadedPersona[];
  readonly callerRecordingsDir: string;
  /**
   * The provider of the caller model. Default: groq. Each caller recording of the provider local
   * holds `provider: "local"`. A caller recording of groq holds no provider key.
   */
  readonly provider?: EvalLlmProvider;
  /** Makes the agent adapters of one call, in the sequence of `config.llmModels`. */
  readonly createAgentAdapters: (personaId: string) => readonly LlmAdapter[];
  /** Makes the adapter of the caller model for one call. */
  readonly createCallerAdapter: (personaId: string) => LlmAdapter;
  /** Gives the time of the record run of a call, as an ISO date and time with a UTC offset. */
  readonly recordedAt: () => string;
  /** Default: `virtual`. */
  readonly pacing?: EvalPacing;
  /**
   * Default: a real wait with `setTimeout`. A wait in a request gets the signal of the request as
   * the second argument, and it can stop early when the signal aborts.
   */
  readonly sleep?: RecordSleep;
  /** The clock of the waits, in milliseconds. It must not go back. Default: `performance.now()`. */
  readonly now?: () => number;
  /** Default: `RECORD_TURN_DELAY_MS`. If `0`, the run has no wait before a turn. */
  readonly turnDelayMs?: number;
  /**
   * The minimum time from the start of one request to the start of the next request, in
   * milliseconds. The rule applies to any 2 requests of the run: of the caller model, of the agent
   * models, or one of each. Default: `0`, no wait between requests. The record command gives
   * `RECORD_MIN_REQUEST_INTERVAL_MS`.
   */
  readonly minRequestIntervalMs?: number;
  /**
   * The maximum number of retries of one request after a rate-limit error (HTTP 429). Default:
   * `RECORD_RATE_LIMIT_MAX_RETRIES`. If `0`, the run sends no request again.
   */
  readonly maxRateLimitRetries?: number;
  /**
   * Called before the wait of each retry after a rate-limit error. `model` is the model of the
   * adapter that gave the error. `retry` is 1 for the first retry.
   */
  readonly onRateLimitRetry?: (retry: {
    readonly personaId: string;
    readonly model: string;
    readonly waitMs: number;
    readonly retry: number;
  }) => void;
  /** Default: `RECORD_MAX_CONSECUTIVE_INCOMPLETE`. */
  readonly maxConsecutiveIncomplete?: number;
  /** Default: the default session config of the server. */
  readonly config?: SessionConfig;
  /** Called one time for each call, in sequence. For a recorded call, after the file write. */
  readonly onCall?: (result: RecordedCallerCall) => void;
}

export interface RecordCallerCallsResult {
  /** One item for each input persona, in the input sequence. */
  readonly calls: readonly RecordedCallerCall[];
  /** The sum of the caller requests of all calls. */
  readonly callerRequests: number;
  /** The sum of the agent requests of all calls. */
  readonly agentRequests: number;
}

function realNow(): number {
  return performance.now();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Gives the IDs of the personas that have a valid caller recording of a different caller provider,
 * in the input sequence. A recording with no provider key counts as groq (`recordingProviderOf`). A
 * missing file and a file that is not valid give no ID: a record run can write them again.
 */
export async function callerRecordingsOfOtherProvider(
  personas: readonly Pick<LoadedPersona, "file" | "persona">[],
  callerRecordingsDir: string,
  provider: EvalLlmProvider,
): Promise<string[]> {
  const ids: string[] = [];
  for (const { file, persona } of personas) {
    try {
      const recording = await readRecording(callerRecordingFileFor(file, callerRecordingsDir));
      if (recording !== null && recordingProviderOf(recording) !== provider) {
        ids.push(persona.id);
      }
    } catch (err) {
      if (!(err instanceof RecordingFileError)) {
        throw err;
      }
    }
  }
  return ids;
}

/**
 * Records the simulated calls in sequence, one at a time (`recordCallerCall` with
 * `stopAfterIncompleteStream`), and writes each complete recording directly after its call. A run
 * that stops early thus keeps the complete recordings. A call with a stream that is not complete
 * gets no file, and a file of an earlier run does not change. After
 * `maxConsecutiveIncomplete` incomplete calls in sequence, the run starts no more calls.
 *
 * Before each turn that runs, the run waits `turnDelayMs` if 1 or more requests got to an adapter
 * after the last wait.
 *
 * One pacer of ../record/request-pacing.ts serves all requests of the run, of the caller model and
 * of the agent models. Before each request, the run waits for `minRequestIntervalMs`. After a
 * rate-limit error, it sends the same request again. While the run waits, the virtual time of the
 * session does not move, so the timeouts of the session do not include the wait.
 */
export async function recordCallerCalls(options: RecordCallerCallsOptions): Promise<RecordCallerCallsResult> {
  const turnDelayMs = options.turnDelayMs ?? RECORD_TURN_DELAY_MS;
  const maxConsecutiveIncomplete = options.maxConsecutiveIncomplete ?? RECORD_MAX_CONSECUTIVE_INCOMPLETE;
  const maxRateLimitRetries = options.maxRateLimitRetries ?? RECORD_RATE_LIMIT_MAX_RETRIES;
  const pacing = options.pacing ?? "virtual";
  const provider = options.provider ?? "groq";
  const pacer = new RequestPacer({
    now: options.now ?? realNow,
    sleep: options.sleep ?? realRecordSleep,
    minRequestIntervalMs: options.minRequestIntervalMs ?? 0,
  });

  const results: RecordedCallerCall[] = [];
  let callerTotal = 0;
  let agentTotal = 0;
  /** The requests that got to an adapter after the last wait, or after the start of the run. For the full run. */
  let requestsSinceWait = 0;
  let consecutiveIncomplete = 0;

  const beforeTurn = async (): Promise<void> => {
    if (turnDelayMs > 0 && requestsSinceWait > 0) {
      requestsSinceWait = 0;
      await pacer.wait(turnDelayMs);
    }
  };

  for (const { persona, file } of options.personas) {
    let result: RecordedCallerCall;
    if (consecutiveIncomplete >= maxConsecutiveIncomplete) {
      result = {
        id: persona.id,
        file,
        status: "not_started",
        recordingFile: null,
        callerRequests: 0,
        agentRequests: 0,
        problems: [],
      };
    } else {
      let callerRequests = 0;
      let agentRequests = 0;
      /** Gives `adapter` with the waits of the pacer. `onRequest` counts each request, also each retry. */
      const paced = (adapter: LlmAdapter, onRequest: () => void): LlmAdapter =>
        pacedAdapter(adapter, {
          pacer,
          maxRateLimitRetries,
          onRequest: () => {
            onRequest();
            requestsSinceWait += 1;
          },
          onRateLimitRetry: ({ waitMs, retry }) => {
            options.onRateLimitRetry?.({ personaId: persona.id, model: adapter.model, waitMs, retry });
          },
        });
      let recorded: Pick<RecordCallerCallResult, "recording" | "problems">;
      try {
        const llmAdapters = options.createAgentAdapters(persona.id).map((adapter) =>
          paced(adapter, () => {
            agentRequests += 1;
          }),
        );
        const callerAdapter = paced(options.createCallerAdapter(persona.id), () => {
          callerRequests += 1;
        });
        recorded = await recordCallerCall(persona, {
          llmAdapters,
          callerAdapter,
          pacing,
          realNow: pacer.sessionNow,
          ...(options.config === undefined ? {} : { config: options.config }),
          beforeTurn,
          recordedAt: options.recordedAt(),
          stopAfterIncompleteStream: true,
        });
      } catch (err) {
        recorded = { recording: null, problems: [`The run of the call stopped: ${errorText(err)}`] };
      }
      if (recorded.recording === null) {
        result = {
          id: persona.id,
          file,
          status: "incomplete",
          recordingFile: null,
          callerRequests,
          agentRequests,
          problems: recorded.problems.length > 0 ? recorded.problems : ["The call has no complete recording."],
        };
      } else {
        // A write error is not a problem of the call: it stops the record run.
        const recordingFile = callerRecordingFileFor(file, options.callerRecordingsDir);
        await writeRecording(recordingFile, {
          ...recorded.recording,
          ...(provider === "groq" ? {} : { provider }),
        });
        result = { id: persona.id, file, status: "recorded", recordingFile, callerRequests, agentRequests, problems: [] };
      }
      consecutiveIncomplete = result.status === "recorded" ? 0 : consecutiveIncomplete + 1;
    }
    callerTotal += result.callerRequests;
    agentTotal += result.agentRequests;
    results.push(result);
    options.onCall?.(result);
  }

  return { calls: results, callerRequests: callerTotal, agentRequests: agentTotal };
}
