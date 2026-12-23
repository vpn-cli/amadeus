import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import type { Recording } from "../replay/recording-store.js";
import { LlmRecorder, LlmReplayer, type ReplayMiss } from "../replay/replay-llm.js";
import type { Scenario } from "../scenario.js";
import { runScenario, type RunScenarioOptions, type ScenarioRun } from "./run-scenario.js";

/** The name of the LLM adapters of a replay run. */
export const REPLAY_ADAPTER_NAME = "replay";

export interface RecordScenarioOptions extends RunScenarioOptions {
  /** The time of the record run, as an ISO date and time with a UTC offset. */
  readonly recordedAt: string;
}

export interface RecordScenarioResult {
  readonly run: ScenarioRun;
  /** The recording of the run. `null` if one or more LLM requests have no complete stream. */
  readonly recording: Recording | null;
  /** One line for each LLM request that has no complete stream. */
  readonly problems: readonly string[];
}

/**
 * Runs one scenario with the given LLM adapters, and records each LLM response.
 *
 * The model of adapter `i` must be `config.llmModels[i].model`, because a replay run makes its
 * adapters from `config.llmModels`. The function throws if this is not true.
 */
export async function recordScenario(scenario: Scenario, options: RecordScenarioOptions): Promise<RecordScenarioResult> {
  const { recordedAt, ...runOptions } = options;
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
    llmAdapters: options.llmAdapters.map((adapter) => recorder.wrap(adapter)),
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
