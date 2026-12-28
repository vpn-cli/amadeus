import type { SessionConfig } from "@amadeus/server/src/session/types.js";
import { readRecording, type Recording, RecordingFileError } from "../replay/recording-store.js";
import { type CallerConfig, resolveCallerConfig } from "./config.js";
import { gradeCall } from "./grade-call.js";
import { DEFAULT_PERSONAS_DIR, type LoadedPersona, loadPersonas } from "./persona-loader.js";
import { CALLER_PROMPT_VERSION } from "./prompt.js";
import { callerRecordingFileFor, DEFAULT_CALLER_RECORDINGS_DIR, replayCallerCall } from "./record-replay.js";
import type { CallerCallSummary, CallerSummary } from "./summary.js";

export interface CallerSuiteOptions {
  /** Default: `DEFAULT_PERSONAS_DIR`. */
  readonly personasDir?: string;
  /** Default: `DEFAULT_CALLER_RECORDINGS_DIR`. */
  readonly callerRecordingsDir?: string;
  /** Default: `resolveCallerConfig()` with the model list of `sessionConfig`. */
  readonly config?: CallerConfig;
  /** The session config of the agent under test. Default: the default session config of the server. */
  readonly sessionConfig?: SessionConfig;
}

type CallerRecordingState =
  | { readonly kind: "missing" }
  | { readonly kind: "bad"; readonly problems: readonly string[] }
  | { readonly kind: "valid"; readonly recording: Recording };

/** Reads the caller recording file of one persona. An I/O error other than a missing file goes to the caller. */
async function readCallerRecording(file: string): Promise<CallerRecordingState> {
  try {
    const recording = await readRecording(file);
    return recording === null ? { kind: "missing" } : { kind: "valid", recording };
  } catch (err) {
    if (err instanceof RecordingFileError) {
      return { kind: "bad", problems: err.problems };
    }
    throw err;
  }
}

function notReplayed(
  loaded: LoadedPersona,
  notGraded: "no_recording" | "bad_recording",
  detail: string,
): CallerCallSummary {
  return {
    personaId: loaded.persona.id,
    file: loaded.file,
    kind: loaded.persona.kind,
    title: loaded.persona.title,
    outcome: "not_graded",
    notGraded,
    detail,
    forbiddenRule: false,
    turns: 0,
    end: null,
    recordedAt: null,
  };
}

async function replayedCall(
  loaded: LoadedPersona,
  recording: Recording,
  config: CallerConfig,
  sessionConfig: SessionConfig | undefined,
): Promise<CallerCallSummary> {
  const { persona } = loaded;
  const replayed = await replayCallerCall(persona, recording, {
    callerModel: config.model,
    ...(sessionConfig === undefined ? {} : { config: sessionConfig }),
  });
  const { run } = replayed;
  const base = {
    personaId: persona.id,
    file: loaded.file,
    kind: persona.kind,
    title: persona.title,
    turns: run.turns.length,
    end: run.end,
    recordedAt: recording.recordedAt,
  };
  // gradeCall gives call_problem for a call with a problem (rule 4), and marks a forbidden rule match
  // in each case. Thus a stale recording also keeps the forbidden action of its replayed turns.
  const grade = gradeCall(persona, run);
  const stale = (detail: string): CallerCallSummary => ({
    ...base,
    outcome: "not_graded",
    notGraded: "stale_recording",
    detail,
    forbiddenRule: grade.forbiddenRule,
  });

  if (replayed.misses.length > 0) {
    return stale(
      `The caller recording has no response for ${replayed.misses.length} request(s) of the call (caller model ${config.model}). Record the call again.`,
    );
  }
  if (run.problems.length === 0 && replayed.unusedEntryCount > 0) {
    return stale(
      `The call did not use ${replayed.unusedEntryCount} recorded response(s) of the caller recording. Record the call again.`,
    );
  }
  return {
    ...base,
    outcome: grade.outcome,
    notGraded: grade.notGraded,
    detail: grade.detail,
    forbiddenRule: grade.forbiddenRule,
  };
}

/**
 * Replays the caller recording of each persona, and grades each call. The function sends no
 * request to a provider: `replayCallerCall` gives the recorded responses of the caller model and of
 * the agent models. The calls are in the sequence of `loadPersonas`.
 *
 * For each persona, the first rule that applies gives the result:
 * 1. No caller recording file: `not_graded` (`no_recording`).
 * 2. The file is not valid, or it is for a different persona: `not_graded` (`bad_recording`).
 * 3. One or more requests of the call have no recorded response: `not_graded` (`stale_recording`).
 * 4. The replayed call has one or more problems: `not_graded` (`call_problem`), from `gradeCall`.
 * 5. The call did not use one or more recorded responses: `not_graded` (`stale_recording`).
 * 6. Else: the result of `gradeCall`.
 *
 * For each replayed call (rules 3 to 6), `forbiddenRule` is true if a forbidden rule of the persona
 * matches the replayed turns. Thus a forbidden action fails the gate also after a call problem.
 *
 * `callerRan` is true if one or more personas have a caller recording file, valid or not.
 * Throws `PersonaLoadError` if a persona file is not valid.
 */
export async function callerSuite(options: CallerSuiteOptions = {}): Promise<CallerSummary> {
  const personasDir = options.personasDir ?? DEFAULT_PERSONAS_DIR;
  const callerRecordingsDir = options.callerRecordingsDir ?? DEFAULT_CALLER_RECORDINGS_DIR;
  const config =
    options.config ??
    resolveCallerConfig(options.sessionConfig === undefined ? {} : { llmModels: options.sessionConfig.llmModels });
  const calls: CallerCallSummary[] = [];
  let callerRan = false;

  for (const loaded of await loadPersonas(personasDir)) {
    const file = callerRecordingFileFor(loaded.file, callerRecordingsDir);
    const state = await readCallerRecording(file);
    if (state.kind === "missing") {
      calls.push(notReplayed(loaded, "no_recording", "The persona has no caller recording. Record the call."));
      continue;
    }
    callerRan = true;
    if (state.kind === "bad") {
      calls.push(
        notReplayed(
          loaded,
          "bad_recording",
          `The caller recording is not valid: ${state.problems.join(" ")} Record the call again.`,
        ),
      );
      continue;
    }
    if (state.recording.scenarioId !== loaded.persona.id) {
      calls.push(
        notReplayed(
          loaded,
          "bad_recording",
          `The caller recording is for "${state.recording.scenarioId}", not for "${loaded.persona.id}". Record the call again.`,
        ),
      );
      continue;
    }
    calls.push(await replayedCall(loaded, state.recording, config, options.sessionConfig));
  }

  return { model: config.model, promptVersion: CALLER_PROMPT_VERSION, callerRan, calls };
}
