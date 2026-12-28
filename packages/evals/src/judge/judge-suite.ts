import { fileURLToPath } from "node:url";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { EvalLlmProvider } from "../llm-provider.js";
import {
  readRecording,
  type Recording,
  RecordingFileError,
  recordingFileFor,
  recordingProviderOf,
} from "../replay/recording-store.js";
import { LlmReplayer, ReplayMissError } from "../replay/replay-llm.js";
import { buildLlmRequest, type LlmRequest } from "../replay/request-key.js";
import { scenarioRan, type ScenarioSummary, type SuiteSummary } from "../report/run-suite.js";
import type { ToolResultRecord } from "../turn-result.js";
import { type JudgeConfig, resolveJudgeConfig } from "./config.js";
import { judgeTurn } from "./judge-turn.js";
import { buildJudgeMessages, type JudgeInput, JUDGE_PROMPT_VERSION } from "./prompt.js";
import { routeTurn } from "./route.js";
import { type FaithfulnessSummary, type JudgeRoute, notSentText, type TurnFaithfulness } from "./summary.js";

/**
 * The judge recording directory of this package. It is beside the recording directory of the LLM
 * under test, and it holds the judge responses in the same recording file format.
 */
export const DEFAULT_JUDGE_RECORDINGS_DIR = fileURLToPath(new URL("../../judge-recordings", import.meta.url));

export interface JudgeSuiteOptions {
  /** Default: `DEFAULT_JUDGE_RECORDINGS_DIR`. */
  readonly judgeRecordingsDir?: string;
  /** Default: `resolveJudgeConfig()`. */
  readonly config?: JudgeConfig;
  /**
   * The judge provider of the run. Default: groq. `planJudge` and `recordJudge` reuse a recorded
   * response only from a judge recording of this provider, and `judgeSuite` replays only such a
   * recording.
   */
  readonly provider?: EvalLlmProvider;
}

/**
 * The judge input of one turn: the user text, the reply and the tool results of the turn, and the
 * tool results of all earlier turns of the scenario, in sequence. `turnIndex` starts at 0.
 */
export function judgeInputOf(scenario: ScenarioSummary, turnIndex: number): JudgeInput {
  const turn = scenario.turns[turnIndex];
  if (turn === undefined) {
    throw new RangeError(`Scenario "${scenario.id}" has no turn with the index ${turnIndex}.`);
  }
  const earlierToolResults: ToolResultRecord[] = scenario.turns.slice(0, turnIndex).flatMap((earlier) => earlier.toolResults);
  return { user: turn.user, reply: turn.reply, toolResults: turn.toolResults, earlierToolResults };
}

/** The LLM request of the judge for one turn. Its key finds the response in a judge recording. */
export function judgeRequestOf(config: JudgeConfig, input: JudgeInput): LlmRequest {
  return buildLlmRequest(config.model, buildJudgeMessages(input), []);
}

/** The path of the judge recording file of one scenario (the same layout as the recordings of the LLM under test). */
export function judgeRecordingFileFor(scenarioFile: string, judgeRecordingsDir?: string): string {
  return recordingFileFor(scenarioFile, judgeRecordingsDir ?? DEFAULT_JUDGE_RECORDINGS_DIR);
}

/** The routes of the turns of one scenario (see `routeTurn`). */
export function routesOf(scenario: ScenarioSummary): readonly JudgeRoute[] {
  const ran = scenarioRan(scenario.status);
  return scenario.turns.map((turn) => routeTurn(turn, ran));
}

/** The judge recording of one scenario: `missing` (no file), `bad` (not valid) or `valid`. */
export type JudgeRecordingState =
  | { readonly kind: "missing" }
  | { readonly kind: "bad"; readonly problems: readonly string[] }
  | { readonly kind: "valid"; readonly recording: Recording };

/** Reads the judge recording file of one scenario. An I/O error other than a missing file goes to the caller. */
export async function readJudgeRecording(file: string): Promise<JudgeRecordingState> {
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

function notSent(scenarioId: string, turnIndex: number, route: Exclude<JudgeRoute, "judge">): TurnFaithfulness {
  return {
    scenarioId,
    turnIndex,
    route,
    verdict: null,
    notJudged: null,
    detail: `Not sent to the judge: ${notSentText(route)}.`,
  };
}

/** Replays the judge request of one turn. A request with no recorded response gives "stale_recording". */
async function replayTurn(
  adapter: LlmAdapter,
  input: JudgeInput,
  model: string,
): Promise<Pick<TurnFaithfulness, "verdict" | "notJudged" | "detail">> {
  try {
    const outcome = await judgeTurn(adapter, input);
    if (outcome.kind === "verdict") {
      return { verdict: outcome.verdict, notJudged: null, detail: outcome.reason };
    }
    return { verdict: null, notJudged: "bad_output", detail: `The judge output is not the strict format: ${outcome.problem}` };
  } catch (err) {
    if (!(err instanceof ReplayMissError)) {
      throw err;
    }
    return {
      verdict: null,
      notJudged: "stale_recording",
      detail: `The judge recording has no response for the judge request of this turn (model ${model}). Record the judge again.`,
    };
  }
}

/**
 * Judges a suite run from the judge recordings, with no network. Deterministic graders come first:
 * only a turn with the route "judge" (`routeTurn`: the scenario ran, the turn has a tool result and
 * a reply, and no check of the turn fails) goes to the judge. Each other turn gets no verdict, and
 * its detail names the rule that keeps it from the judge.
 *
 * A turn that goes to the judge gets a verdict only from a valid judge recording with a response for
 * its request. Else it is not judged, with a cause: "no_recording", "bad_recording",
 * "stale_recording" or "bad_output". A turn that is not judged is never a pass. The function sends
 * no request to a provider: it replays the judge recordings with `LlmReplayer`.
 *
 * It replays only a judge recording of the judge provider of the run. The verdicts of a different
 * provider are not the verdicts of this judge, also with an equal model name. The turns of such a
 * recording get the cause "stale_recording".
 */
export async function judgeSuite(suite: SuiteSummary, options: JudgeSuiteOptions = {}): Promise<FaithfulnessSummary> {
  const config = options.config ?? resolveJudgeConfig();
  const provider = options.provider ?? "groq";
  const turns: TurnFaithfulness[] = [];
  let judgeRan = false;

  for (const scenario of suite.scenarios) {
    const routes = routesOf(scenario);
    if (!routes.includes("judge")) {
      routes.forEach((route, turnIndex) => {
        if (route !== "judge") {
          turns.push(notSent(scenario.id, turnIndex, route));
        }
      });
      continue;
    }

    const state = await readJudgeRecording(judgeRecordingFileFor(scenario.file, options.judgeRecordingsDir));
    if (state.kind !== "missing") {
      judgeRan = true;
    }
    const recordingProvider = state.kind === "valid" ? recordingProviderOf(state.recording) : null;
    const adapter =
      state.kind === "valid" && recordingProvider === provider
        ? new LlmReplayer({ recording: state.recording }).adapter({ name: "replay", model: config.model })
        : null;

    for (const [turnIndex, route] of routes.entries()) {
      if (route !== "judge") {
        turns.push(notSent(scenario.id, turnIndex, route));
        continue;
      }
      const base = { scenarioId: scenario.id, turnIndex, route } as const;
      if (adapter !== null) {
        turns.push({ ...base, ...(await replayTurn(adapter, judgeInputOf(scenario, turnIndex), config.model)) });
      } else if (state.kind === "bad") {
        turns.push({
          ...base,
          verdict: null,
          notJudged: "bad_recording",
          detail: `The judge recording file is not valid: ${state.problems.join("; ")}`,
        });
      } else if (recordingProvider !== null) {
        turns.push({
          ...base,
          verdict: null,
          notJudged: "stale_recording",
          detail: `The judge recording was made by the provider ${recordingProvider}, not by the judge provider ${provider} of this run. Record the judge again.`,
        });
      } else {
        turns.push({ ...base, verdict: null, notJudged: "no_recording", detail: "The scenario has no judge recording file." });
      }
    }
  }

  return { model: config.model, provider, promptVersion: JUDGE_PROMPT_VERSION, judgeRan, turns };
}
