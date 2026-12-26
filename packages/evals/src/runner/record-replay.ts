import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import type { Recording } from "../replay/recording-store.js";
import { LlmRecorder, LlmReplayer, type LlmStreamWithMeta, type ReplayMiss } from "../replay/replay-llm.js";
import type { Scenario } from "../scenario.js";
import { runScenario, type RunScenarioOptions, type ScenarioRun } from "./run-scenario.js";

/** The name of the LLM adapters of a replay run. */
export const REPLAY_ADAPTER_NAME = "replay";

/** The error of a `stream` call that a record run refuses after a stream that is not complete. */
export const STOPPED_RECORD_MESSAGE = "The record run sends no more requests for this scenario.";

export interface RecordScenarioOptions extends RunScenarioOptions {
  /** The time of the record run, as an ISO date and time with a UTC offset. */
  readonly recordedAt: string;
  /**
   * If `true`, the run sends no more requests after the first request that has no complete stream:
   * each later `stream` call throws, and no adapter gets the call. A scenario with such a request
   * gets no recording, so a later request (and each failover request) has no use.
   * Default: `false`.
   */
  readonly stopAfterIncompleteStream?: boolean;
}

export interface RecordScenarioResult {
  readonly run: ScenarioRun;
  /** The recording of the run. `null` if one or more LLM requests have no complete stream. */
  readonly recording: Recording | null;
  /** One line for each LLM request that has no complete stream. */
  readonly problems: readonly string[];
}

/**
 * Gives an adapter that refuses each `stream` call after the recorder has a problem. A refused
 * call does not get to `recorded`, so it is not a request of the recorder.
 */
export function stopAfterProblem(recorder: LlmRecorder, recorded: LlmAdapter): LlmAdapter {
  const stream: LlmStreamWithMeta = (messages, tools, signal, meta) => {
    if (recorder.problems.length > 0) {
      throw new Error(STOPPED_RECORD_MESSAGE);
    }
    return (recorded.stream as LlmStreamWithMeta).call(recorded, messages, tools, signal, meta);
  };
  return { name: recorded.name, model: recorded.model, stream };
}

/**
 * Runs one scenario with the given LLM adapters, and records each LLM response.
 *
 * The model of adapter `i` must be `config.llmModels[i].model`, because a replay run makes its
 * adapters from `config.llmModels`. The function throws if this is not true.
 */
export async function recordScenario(scenario: Scenario, options: RecordScenarioOptions): Promise<RecordScenarioResult> {
  const { recordedAt, stopAfterIncompleteStream = false, ...runOptions } = options;
  const models = (options.config ?? DEFAULT_SESSION_CONFIG).llmModels.map((entry) => entry.model);
  const adapterModels = options.llmAdapters.map((adapter) => adapter.model);
  if (adapterModels.length !== models.length || adapterModels.some((model, index) => model !== models[index])) {
    throw new Error(
      `The models of the LLM adapters (${adapterModels.join(", ")}) must be the models of config.llmModels (${models.join(", ")})`,
    );
  }

  const recorder = new LlmRecorder({ scenarioId: scenario.id });
  const run = await runScenario(scenario, {
    ...runOptions,
    llmAdapters: options.llmAdapters.map((adapter) => {
      const recorded = recorder.wrap(adapter);
      return stopAfterIncompleteStream ? stopAfterProblem(recorder, recorded) : recorded;
    }),
  });
  const problems = recorder.problems;
  return { run, recording: problems.length === 0 ? recorder.toRecording(recordedAt) : null, problems };
}

export type ReplayScenarioOptions = Omit<RunScenarioOptions, "llmAdapters" | "pacing">;

export interface ReplayScenarioResult {
  readonly run: ScenarioRun;
  /** The LLM requests that had no recorded response. If there is one or more, the recording is out of date. */
  readonly misses: readonly ReplayMiss[];
  /** The number of recorded responses that no request used. */
  readonly unusedEntryCount: number;
}

/**
 * Runs one scenario with the LLM responses of a recording. The run needs no API key, no network
 * and no real wait. Throws if the recording is for another scenario.
 */
export async function replayScenario(
  scenario: Scenario,
  recording: Recording,
  options: ReplayScenarioOptions = {},
): Promise<ReplayScenarioResult> {
  if (recording.scenarioId !== scenario.id) {
    throw new Error(`The recording is for scenario "${recording.scenarioId}", not for scenario "${scenario.id}"`);
  }
  const replayer = new LlmReplayer({ recording });
  const run = await runScenario(scenario, {
    ...options,
    pacing: "virtual",
    llmAdapters: (options.config ?? DEFAULT_SESSION_CONFIG).llmModels.map((entry) =>
      replayer.adapter({ name: REPLAY_ADAPTER_NAME, model: entry.model }),
    ),
  });
  return { run, misses: replayer.misses, unusedEntryCount: replayer.unusedEntryCount };
}
