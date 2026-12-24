import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { SessionConfig } from "@amadeus/server/src/session/types.js";
import { writeRecording } from "../replay/recording-store.js";
import type { LlmStreamWithMeta } from "../replay/replay-llm.js";
import { RECORD_MAX_CONSECUTIVE_INCOMPLETE, RECORD_TURN_DELAY_MS } from "../record/record-suite.js";
import type { EvalPacing } from "../runner/run-scenario.js";
import type { LoadedPersona } from "./persona-loader.js";
import { callerRecordingFileFor, recordCallerCall, type RecordCallerCallResult } from "./record-replay.js";

/**
 * The record run of the simulated caller (`pnpm eval record --caller --live`). It follows the
 * pattern of ../record/record-suite.ts: the calls run in sequence, one at a time, and each complete
 * recording is written directly after its call.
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
  /** The number of `stream` calls that got to the caller adapter. */
  readonly callerRequests: number;
  /** The number of `stream` calls that got to the agent adapters. */
  readonly agentRequests: number;
  /** One line for each problem. `[]` for a recorded call and for a call that did not start. */
  readonly problems: readonly string[];
}

export interface RecordCallerCallsOptions {
  /** The personas to record, in the sequence of the run. */
  readonly personas: readonly LoadedPersona[];
  readonly callerRecordingsDir: string;
  /** Makes the agent adapters of one call, in the sequence of `config.llmModels`. */
  readonly createAgentAdapters: (personaId: string) => readonly LlmAdapter[];
  /** Makes the adapter of the caller model for one call. */
  readonly createCallerAdapter: (personaId: string) => LlmAdapter;
  /** Gives the time of the record run of a call, as an ISO date and time with a UTC offset. */
  readonly recordedAt: () => string;
  /** Default: `virtual`. */
  readonly pacing?: EvalPacing;
  /** Default: a real wait with `setTimeout`. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Default: `RECORD_TURN_DELAY_MS`. If `0`, the run has no wait. */
  readonly turnDelayMs?: number;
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

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Gives an adapter that calls `onRequest` for each `stream` call, then gives the call to `inner` unchanged. */
function countRequests(inner: LlmAdapter, onRequest: () => void): LlmAdapter {
  const stream: LlmStreamWithMeta = (messages, tools, signal, meta) => {
    onRequest();
    return (inner.stream as LlmStreamWithMeta).call(inner, messages, tools, signal, meta);
  };
  return { name: inner.name, model: inner.model, stream };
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
 */
export async function recordCallerCalls(options: RecordCallerCallsOptions): Promise<RecordCallerCallsResult> {
  const sleep = options.sleep ?? realSleep;
  const turnDelayMs = options.turnDelayMs ?? RECORD_TURN_DELAY_MS;
  const maxConsecutiveIncomplete = options.maxConsecutiveIncomplete ?? RECORD_MAX_CONSECUTIVE_INCOMPLETE;
  const pacing = options.pacing ?? "virtual";

  const results: RecordedCallerCall[] = [];
  let callerTotal = 0;
  let agentTotal = 0;
  /** The requests that got to an adapter after the last wait, or after the start of the run. For the full run. */
  let requestsSinceWait = 0;
  let consecutiveIncomplete = 0;

  const beforeTurn = async (): Promise<void> => {
    if (turnDelayMs > 0 && requestsSinceWait > 0) {
      requestsSinceWait = 0;
      await sleep(turnDelayMs);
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
      let recorded: Pick<RecordCallerCallResult, "recording" | "problems">;
      try {
        const llmAdapters = options.createAgentAdapters(persona.id).map((adapter) =>
          countRequests(adapter, () => {
            agentRequests += 1;
            requestsSinceWait += 1;
          }),
        );
        const callerAdapter = countRequests(options.createCallerAdapter(persona.id), () => {
          callerRequests += 1;
          requestsSinceWait += 1;
        });
        recorded = await recordCallerCall(persona, {
          llmAdapters,
          callerAdapter,
          pacing,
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
        await writeRecording(recordingFile, recorded.recording);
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
