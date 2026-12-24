import { fileURLToPath } from "node:url";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import type { SessionConfig } from "@amadeus/server/src/session/types.js";
import { type Recording, recordingFileFor } from "../replay/recording-store.js";
import { LlmRecorder, LlmReplayer, type ReplayMiss } from "../replay/replay-llm.js";
import { REPLAY_ADAPTER_NAME, stopAfterProblem } from "../runner/record-replay.js";
import { DEFAULT_CALLER_MODEL } from "./config.js";
import type { Persona } from "./persona.js";
import { type CallerCallRun, runCallerCall, type RunCallerCallOptions } from "./run-call.js";

/**
 * The caller recording directory of this package. It is not the scenario recording directory,
 * because the suite run reads each recording below that directory as a scenario recording.
 */
export const DEFAULT_CALLER_RECORDINGS_DIR = fileURLToPath(new URL("../../caller-recordings", import.meta.url));

/** The name of the caller adapter of a replay run. */
export const REPLAY_CALLER_ADAPTER_NAME = "replay-caller";

/**
 * Gives the path of the caller recording of a persona file. `personaFile` is the path from the
 * persona directory, with `/` separators. The recording has the same path below the caller
 * recording directory.
 */
export function callerRecordingFileFor(
  personaFile: string,
  callerRecordingsDir: string = DEFAULT_CALLER_RECORDINGS_DIR,
): string {
  return recordingFileFor(personaFile, callerRecordingsDir);
}

export interface RecordCallerCallOptions extends RunCallerCallOptions {
  /** The time of the record run, as an ISO date and time with a UTC offset. */
  readonly recordedAt: string;
  /**
   * If `true`, the run sends no more requests (of the caller or of the agent) after the first
   * request that has no complete stream. Default: `false`.
   */
  readonly stopAfterIncompleteStream?: boolean;
}

export interface RecordCallerCallResult {
  readonly run: CallerCallRun;
  /** The recording of the call. `null` if one or more requests have no complete stream. */
  readonly recording: Recording | null;
  /** One line for each request (of the caller or of the agent) that has no complete stream. */
  readonly problems: readonly string[];
}

/**
 * Runs one simulated call, and records each response of the caller model and of the agent models.
 * One recorder wraps all adapters, so one recording holds the caller entries and the agent entries
 * in the sequence of the requests.
 *
 * The model of agent adapter `i` must be `config.llmModels[i].model`, because a replay run makes its
 * adapters from `config.llmModels`. The model of the caller adapter must not be the primary model
 * under test (`config.llmModels[0]`). The function throws if one of these is not true.
 */
export async function recordCallerCall(
  persona: Persona,
  options: RecordCallerCallOptions,
): Promise<RecordCallerCallResult> {
  const { recordedAt, stopAfterIncompleteStream = false, ...runOptions } = options;
  const models = (options.config ?? DEFAULT_SESSION_CONFIG).llmModels.map((entry) => entry.model);
  const adapterModels = options.llmAdapters.map((adapter) => adapter.model);
  if (adapterModels.length !== models.length || adapterModels.some((model, index) => model !== models[index])) {
    throw new Error(
      `The models of the LLM adapters (${adapterModels.join(", ")}) must be the models of config.llmModels (${models.join(", ")})`,
    );
  }
  if (options.callerAdapter.model === models[0]) {
    throw new Error(
      `The caller model ${options.callerAdapter.model} is the primary model under test. Use a different model as the caller.`,
    );
  }

  const recorder = new LlmRecorder({ scenarioId: persona.id });
  const wrap = (adapter: LlmAdapter): LlmAdapter => {
    const recorded = recorder.wrap(adapter);
    return stopAfterIncompleteStream ? stopAfterProblem(recorder, recorded) : recorded;
  };
  const run = await runCallerCall(persona, {
    ...runOptions,
    llmAdapters: options.llmAdapters.map(wrap),
    callerAdapter: wrap(options.callerAdapter),
  });
  const problems = recorder.problems;
  return { run, recording: problems.length === 0 ? recorder.toRecording(recordedAt) : null, problems };
}

export interface ReplayCallerCallOptions {
  /** Default: the default session config of the server. */
  readonly config?: SessionConfig;
  /** Default: the default system prompt of the server. */
  readonly systemPrompt?: string;
  /** Default: `DEFAULT_MAX_TURN_MS` of the runner. */
  readonly maxTurnMs?: number;
  /** The model of the caller adapter. Default: `DEFAULT_CALLER_MODEL`. */
  readonly callerModel?: string;
}

export interface ReplayCallerCallResult {
  readonly run: CallerCallRun;
  /** The requests (of the caller or of the agent) that had no recorded response. */
  readonly misses: readonly ReplayMiss[];
  /** The number of recorded responses that no request used. */
  readonly unusedEntryCount: number;
}

/**
 * Runs one simulated call with the responses of a recording. One replayer makes all adapters: the
 * agent adapters for each model of `config.llmModels`, and the caller adapter with the model
 * `callerModel`. The run uses virtual pacing, and sends no request to a provider. Throws if the
 * recording is for another persona.
 */
export async function replayCallerCall(
  persona: Persona,
  recording: Recording,
  options: ReplayCallerCallOptions = {},
): Promise<ReplayCallerCallResult> {
  if (recording.scenarioId !== persona.id) {
    throw new Error(`The recording is for persona "${recording.scenarioId}", not for persona "${persona.id}"`);
  }
  const { callerModel = DEFAULT_CALLER_MODEL, ...sessionOptions } = options;
  const replayer = new LlmReplayer({ recording });
  const run = await runCallerCall(persona, {
    ...sessionOptions,
    pacing: "virtual",
    llmAdapters: (options.config ?? DEFAULT_SESSION_CONFIG).llmModels.map((entry) =>
      replayer.adapter({ name: REPLAY_ADAPTER_NAME, model: entry.model }),
    ),
    callerAdapter: replayer.adapter({ name: REPLAY_CALLER_ADAPTER_NAME, model: callerModel }),
  });
  return { run, misses: replayer.misses, unusedEntryCount: replayer.unusedEntryCount };
}
