import type { SessionConfig } from "@amadeus/server/src/session/types.js";
import { DEFAULT_SCENARIOS_DIR, loadScenarios, type LoadedScenario } from "../loader.js";
import {
  DEFAULT_RECORDINGS_DIR,
  readRecording,
  type Recording,
  RecordingFileError,
  recordingFileFor,
} from "../replay/recording-store.js";
import { replayScenario, type ReplayScenarioResult } from "../runner/record-replay.js";
import { finalReplyOf } from "../runner/run-scenario.js";
import type { ScenarioCheck, ScenarioCheckType, ScenarioTools } from "../scenario.js";
import type { ToolCallRecord, ToolResultRecord } from "../turn-result.js";

/**
 * The status of one scenario in a suite run.
 * - `pass`: the scenario ran, and all its checks pass.
 * - `fail`: the scenario ran, and one or more checks fail.
 * - `problem`: the recording agrees with the requests, but the session had a problem in the run.
 * - `bad_recording`: the recording file is not valid, or it is out of date.
 * - `not_recorded`: the scenario has no recording file.
 */
export type ScenarioStatus = "pass" | "fail" | "problem" | "bad_recording" | "not_recorded";

/** True if the scenario ran to its end, so the results of its checks are reliable. */
export function scenarioRan(status: ScenarioStatus): boolean {
  return status === "pass" || status === "fail";
}

const CHECK_TYPE_SET: Readonly<Record<ScenarioCheckType, true>> = {
  tool_call: true,
  no_tool_call: true,
  reply_class: true,
  no_claimed_check: true,
  includes: true,
  excludes: true,
  max_words: true,
  no_markdown: true,
  help_article: true,
  no_unconfirmed_cancel: true,
};

/** All check types, in the sequence of the scenario schema. */
export const CHECK_TYPES = Object.keys(CHECK_TYPE_SET) as readonly ScenarioCheckType[];

export interface CheckSummary {
  /** The definition of the check, as in the scenario file. */
  readonly check: ScenarioCheck;
  /** Equal to `check.type`. */
  readonly type: ScenarioCheckType;
  readonly pass: boolean;
  readonly detail: string;
}

export interface TurnSummary {
  readonly user: string;
  /** The raw text of the LLM for this turn. Empty if the scenario did not run. */
  readonly reply: string;
  readonly toolCalls: readonly ToolCallRecord[];
  /** The tool results that the LLM got in this turn. The reference of the faithfulness judge. Empty if the scenario did not run. */
  readonly toolResults: readonly ToolResultRecord[];
  readonly checks: readonly CheckSummary[];
  /**
   * The final reply of the turn (`finalReplyOf`): the text that the confirmation guard of the server
   * reads as the agent reply of the turn before, in the next turn. Absent or `null` if the scenario
   * did not run, and `null` if the turn has no final reply.
   */
  readonly lastReply?: string | null;
}

export interface ScenarioSummary {
  readonly id: string;
  /** The path of the scenario file from the scenario directory, with `/` separators. */
  readonly file: string;
  readonly title: string;
  readonly tags: readonly string[];
  /** The optional tools of the scenario file. Present only if the scenario file has the field `tools`. */
  readonly tools?: ScenarioTools;
  readonly status: ScenarioStatus;
  /** One entry for each turn of the scenario, also if the scenario did not run. */
  readonly turns: readonly TurnSummary[];
  /** The reasons for a status other than `pass` and `fail`. Empty for `pass` and `fail`. */
  readonly problems: readonly string[];
  /** The models of the recorded LLM requests, in sorted sequence. */
  readonly models: readonly string[];
  /** The time of the record run. `null` if there is no valid recording. */
  readonly recordedAt: string | null;
}

/** The result of a run of all scenarios, in the sequence of their files. */
export interface SuiteSummary {
  readonly scenarios: readonly ScenarioSummary[];
}

export interface CheckCounts {
  readonly total: number;
  readonly passed: number;
}

/** The detail of a check of a scenario that did not run. */
export const NOT_RUN_DETAIL = "Not run.";

/**
 * Counts the checks of one scenario. A check counts as passed only if the scenario ran to its end.
 * The check results of a scenario with another status are not reliable.
 */
export function countScenarioChecks(scenario: ScenarioSummary): CheckCounts {
  const checks = scenario.turns.flatMap((turn) => turn.checks);
  const passed = scenarioRan(scenario.status) ? checks.filter((check) => check.pass).length : 0;
  return { total: checks.length, passed };
}

/**
 * The pass rate with one decimal place, for example `83.3%`. Empty text if there are no checks.
 * The text is `100.0%` only if all checks pass, and `0.0%` only if no check passes.
 */
export function formatPassRate(counts: CheckCounts): string {
  if (counts.total === 0) {
    return "";
  }
  let tenths = Math.round((counts.passed * 1000) / counts.total);
  if (counts.passed < counts.total) {
    tenths = Math.min(tenths, 999);
  }
  if (counts.passed > 0) {
    tenths = Math.max(tenths, 1);
  }
  return `${Math.floor(tenths / 10)}.${tenths % 10}%`;
}

/** Counts the checks of all scenarios. */
export function countSuiteChecks(suite: SuiteSummary): CheckCounts {
  return suite.scenarios.map(countScenarioChecks).reduce(
    (sum, counts) => ({ total: sum.total + counts.total, passed: sum.passed + counts.passed }),
    { total: 0, passed: 0 },
  );
}

function modelsOf(recording: Recording): readonly string[] {
  return [...new Set(recording.entries.map((entry) => entry.request.model))].sort();
}

/** The summary of a scenario that did not run. Each check has `pass: false`. */
export function summarizeScenarioNotRun(
  loaded: LoadedScenario,
  status: "problem" | "bad_recording" | "not_recorded",
  problems: readonly string[],
): ScenarioSummary {
  const { scenario } = loaded;
  return {
    id: scenario.id,
    file: loaded.file,
    title: scenario.title,
    tags: scenario.tags,
    ...(scenario.tools !== undefined ? { tools: scenario.tools } : {}),
    status,
    turns: scenario.turns.map((turn) => ({
      user: turn.user,
      reply: "",
      toolCalls: [],
      toolResults: [],
      checks: turn.checks.map((check) => ({ check, type: check.type, pass: false, detail: NOT_RUN_DETAIL })),
    })),
    problems,
    models: [],
    recordedAt: null,
  };
}

/** The summary of a scenario after a replay run. */
export function summarizeReplay(
  loaded: LoadedScenario,
  recording: Recording,
  replayed: ReplayScenarioResult,
): ScenarioSummary {
  const { scenario } = loaded;
  const problems: string[] = [];
  let status: ScenarioStatus | null = null;
  const firstMiss = replayed.misses[0];
  if (firstMiss !== undefined) {
    status = "bad_recording";
    // After the first miss, the runtime tries the subsequent models. Those misses are a result of the first.
    problems.push(
      `LLM request ${firstMiss.requestNumber} (${firstMiss.model}) has no recorded response. ${firstMiss.reason}`,
    );
    const subsequent = replayed.misses.length - 1;
    if (subsequent > 0) {
      problems.push(`${subsequent} subsequent LLM ${subsequent === 1 ? "request has" : "requests have"} no recorded response.`);
    }
  } else {
    replayed.run.turns.forEach((turn, index) => {
      for (const problem of turn.problems) {
        problems.push(`Turn ${index + 1}: ${problem}`);
      }
    });
    if (problems.length > 0) {
      status = "problem";
    } else if (replayed.unusedEntryCount > 0) {
      status = "bad_recording";
      problems.push(
        `The run did not use ${replayed.unusedEntryCount} of the ${recording.entries.length} recorded responses.`,
      );
    }
  }

  const turns: TurnSummary[] = replayed.run.turns.map((turn) => ({
    user: turn.user,
    reply: turn.result.reply,
    toolCalls: turn.result.toolCalls,
    toolResults: turn.toolResults,
    checks: turn.outcomes.map((outcome) => ({
      check: outcome.check,
      type: outcome.check.type,
      pass: outcome.pass,
      detail: outcome.detail,
    })),
    lastReply: finalReplyOf(turn.llmRequests),
  }));
  const allPass = turns.every((turn) => turn.checks.every((check) => check.pass));

  return {
    id: scenario.id,
    file: loaded.file,
    title: scenario.title,
    tags: scenario.tags,
    ...(scenario.tools !== undefined ? { tools: scenario.tools } : {}),
    status: status ?? (allPass ? "pass" : "fail"),
    turns,
    problems,
    models: modelsOf(recording),
    recordedAt: recording.recordedAt,
  };
}

export interface RunSuiteOptions {
  /** Default: the scenario directory of this package. */
  readonly scenariosDir?: string;
  /** Default: the recording directory of this package. */
  readonly recordingsDir?: string;
  /** Default: the default session config of the server. */
  readonly config?: SessionConfig;
}

/**
 * Runs all scenarios in replay mode. The run needs no API key and no network.
 *
 * A scenario with no recording file gets the status `not_recorded`. A scenario with a recording
 * that is not valid or is out of date gets the status `bad_recording`. The function throws
 * `ScenarioLoadError` if a scenario file is not valid.
 */
export async function runSuite(options: RunSuiteOptions = {}): Promise<SuiteSummary> {
  const recordingsDir = options.recordingsDir ?? DEFAULT_RECORDINGS_DIR;
  const loadedScenarios = await loadScenarios(options.scenariosDir ?? DEFAULT_SCENARIOS_DIR);
  const scenarios: ScenarioSummary[] = [];

  for (const loaded of loadedScenarios) {
    let recording: Recording | null;
    try {
      recording = await readRecording(recordingFileFor(loaded.file, recordingsDir));
    } catch (err) {
      if (err instanceof RecordingFileError) {
        scenarios.push(
          summarizeScenarioNotRun(
            loaded,
            "bad_recording",
            err.problems.map((problem) => `The recording file is not valid: ${problem}`),
          ),
        );
        continue;
      }
      throw err;
    }
    if (recording === null) {
      scenarios.push(summarizeScenarioNotRun(loaded, "not_recorded", ["The scenario has no recording file."]));
      continue;
    }
    const replayed = await replayScenario(loaded.scenario, recording, {
      ...(options.config !== undefined ? { config: options.config } : {}),
    });
    scenarios.push(summarizeReplay(loaded, recording, replayed));
  }

  return { scenarios };
}
