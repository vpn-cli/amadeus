import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { SessionConfig } from "@amadeus/server/src/session/types.js";
import type { LoadedScenario } from "../loader.js";
import { recordingFileFor, writeRecording } from "../replay/recording-store.js";
import { type RecordScenarioResult, recordScenario } from "../runner/record-replay.js";
import type { EvalPacing } from "../runner/run-scenario.js";
import {
  pacedAdapter,
  RECORD_RATE_LIMIT_MAX_RETRIES,
  type RecordSleep,
  realRecordSleep,
  RequestPacer,
} from "./request-pacing.js";

/**
 * The wait before a turn of a record run, in milliseconds, when one or more requests went to the
 * provider after the last wait. This value is an estimate for the limit of 8000 tokens per minute
 * of the provider. It is not a measured value.
 */
export const RECORD_TURN_DELAY_MS = 8000;

/** After this number of incomplete scenarios in sequence, the record run starts no more scenarios. */
export const RECORD_MAX_CONSECUTIVE_INCOMPLETE = 2;

/**
 * The result of one scenario of a record run.
 * - `recorded`: all streams are complete, and the recording file is written.
 * - `incomplete`: one or more streams are not complete, or the run of the scenario stopped. No file is written.
 * - `not_started`: the record run stopped before this scenario.
 */
export type RecordedScenarioStatus = "recorded" | "incomplete" | "not_started";

export interface RecordedScenario {
  readonly id: string;
  /** The scenario file, relative to the scenario directory. */
  readonly file: string;
  readonly status: RecordedScenarioStatus;
  /** The path of the recording file that the run wrote. `null` if the run wrote no file. */
  readonly recordingFile: string | null;
  /** The number of requests that got to an adapter. Each retry after a rate-limit error is also a request. */
  readonly requests: number;
  /** One line for each problem. `[]` for a recorded scenario and for a scenario that did not start. */
  readonly problems: readonly string[];
}

export interface RecordSuiteOptions {
  /** The scenarios to record, in the sequence of the run. */
  readonly scenarios: readonly LoadedScenario[];
  readonly recordingsDir: string;
  /** Makes the LLM adapters of one scenario, in the sequence of `config.llmModels`. */
  readonly createAdapters: (scenarioId: string) => readonly LlmAdapter[];
  /** Gives the time of the record run of a scenario, as an ISO date and time with a UTC offset. */
  readonly recordedAt: () => string;
  /** Default: `virtual`. */
  readonly pacing?: EvalPacing;
  /**
   * Default: a real wait with `setTimeout`. A wait in a turn gets the signal of the request as the
   * second argument, and it can stop early when the signal aborts.
   */
  readonly sleep?: RecordSleep;
  /** The clock of the waits, in milliseconds. It must not go back. Default: `performance.now()`. */
  readonly now?: () => number;
  /** Default: `RECORD_TURN_DELAY_MS`. If `0`, the run has no wait before a turn. */
  readonly turnDelayMs?: number;
  /**
   * The minimum time from the start of one request to the start of the next request, in
   * milliseconds. Default: `0`, no wait between requests. The record command gives
   * `RECORD_MIN_REQUEST_INTERVAL_MS`.
   */
  readonly minRequestIntervalMs?: number;
  /**
   * The maximum number of retries of one request after a rate-limit error (HTTP 429). Default:
   * `RECORD_RATE_LIMIT_MAX_RETRIES`. If `0`, the run sends no request again.
   */
  readonly maxRateLimitRetries?: number;
  /** Called before the wait of each retry after a rate-limit error. `retry` is 1 for the first retry. */
  readonly onRateLimitRetry?: (retry: {
    readonly scenarioId: string;
    readonly waitMs: number;
    readonly retry: number;
  }) => void;
  /** Default: `RECORD_MAX_CONSECUTIVE_INCOMPLETE`. */
  readonly maxConsecutiveIncomplete?: number;
  /** Default: the default session config of the server. */
  readonly config?: SessionConfig;
  /** Called one time for each scenario, in sequence. For a recorded scenario, after the file write. */
  readonly onScenario?: (result: RecordedScenario) => void;
}

export interface RecordSuiteResult {
  /** One item for each input scenario, in the input sequence. */
  readonly scenarios: readonly RecordedScenario[];
  /** The sum of the requests of all scenarios. */
  readonly requests: number;
}

function realNow(): number {
  return performance.now();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Records the scenarios in sequence, one at a time, and writes each complete recording directly
 * after its scenario. A run that stops early thus keeps the complete recordings. A scenario with a
 * stream that is not complete gets no file, and a file of an earlier run does not change.
 *
 * Before each request, the run waits for `minRequestIntervalMs` (request-pacing.ts). After a
 * rate-limit error, it sends the same request again. While the run waits, the virtual time of the
 * session does not move, so the timeouts of the session do not include the wait.
 */
export async function recordSuite(options: RecordSuiteOptions): Promise<RecordSuiteResult> {
  const turnDelayMs = options.turnDelayMs ?? RECORD_TURN_DELAY_MS;
  const maxConsecutiveIncomplete = options.maxConsecutiveIncomplete ?? RECORD_MAX_CONSECUTIVE_INCOMPLETE;
  const maxRateLimitRetries = options.maxRateLimitRetries ?? RECORD_RATE_LIMIT_MAX_RETRIES;
  const pacing = options.pacing ?? "virtual";
  const pacer = new RequestPacer({
    now: options.now ?? realNow,
    sleep: options.sleep ?? realRecordSleep,
    minRequestIntervalMs: options.minRequestIntervalMs ?? 0,
  });

  const results: RecordedScenario[] = [];
  let total = 0;
  /** The requests that got to an adapter after the last wait, or after the start of the run. For the full run. */
  let requestsSinceWait = 0;
  let consecutiveIncomplete = 0;

  const beforeTurn = async (): Promise<void> => {
    if (turnDelayMs > 0 && requestsSinceWait > 0) {
      requestsSinceWait = 0;
      await pacer.wait(turnDelayMs);
    }
  };

  for (const loaded of options.scenarios) {
    const { scenario, file } = loaded;
    let result: RecordedScenario;
    if (consecutiveIncomplete >= maxConsecutiveIncomplete) {
      result = { id: scenario.id, file, status: "not_started", recordingFile: null, requests: 0, problems: [] };
    } else {
      let requests = 0;
      const llmAdapters = options.createAdapters(scenario.id).map((adapter) =>
        pacedAdapter(adapter, {
          pacer,
          maxRateLimitRetries,
          onRequest: () => {
            requests += 1;
            requestsSinceWait += 1;
          },
          onRateLimitRetry: ({ waitMs, retry }) => {
            options.onRateLimitRetry?.({ scenarioId: scenario.id, waitMs, retry });
          },
        }),
      );
      let recorded: Pick<RecordScenarioResult, "recording" | "problems">;
      try {
        recorded = await recordScenario(scenario, {
          llmAdapters,
          pacing,
          realNow: pacer.sessionNow,
          ...(options.config === undefined ? {} : { config: options.config }),
          beforeTurn,
          recordedAt: options.recordedAt(),
          stopAfterIncompleteStream: true,
        });
      } catch (err) {
        recorded = { recording: null, problems: [`The run of the scenario stopped: ${errorText(err)}`] };
      }
      if (recorded.recording === null) {
        result = {
          id: scenario.id,
          file,
          status: "incomplete",
          recordingFile: null,
          requests,
          problems: recorded.problems,
        };
      } else {
        // A write error is not a problem of the scenario: it stops the record run.
        const recordingFile = recordingFileFor(file, options.recordingsDir);
        await writeRecording(recordingFile, recorded.recording);
        result = { id: scenario.id, file, status: "recorded", recordingFile, requests, problems: [] };
      }
      consecutiveIncomplete = result.status === "recorded" ? 0 : consecutiveIncomplete + 1;
    }
    total += result.requests;
    results.push(result);
    options.onScenario?.(result);
  }

  return { scenarios: results, requests: total };
}
