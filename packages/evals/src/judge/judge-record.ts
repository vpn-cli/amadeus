import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { EvalLlmProvider } from "../llm-provider.js";
import { RECORDING_VERSION, type RecordingEntry, recordingProviderOf, writeRecording } from "../replay/recording-store.js";
import { LlmRecorder } from "../replay/replay-llm.js";
import { llmRequestKey } from "../replay/request-key.js";
import type { ScenarioSummary, SuiteSummary } from "../report/run-suite.js";
import { requiredRequests } from "./budget.js";
import { type JudgeConfig, resolveJudgeConfig } from "./config.js";
import {
  judgeInputOf,
  judgeRecordingFileFor,
  judgeRequestOf,
  type JudgeSuiteOptions,
  readJudgeRecording,
  routesOf,
} from "./judge-suite.js";
import { judgeTurn } from "./judge-turn.js";
import type { JudgeInput } from "./prompt.js";

/**
 * The wait between two judge requests of a live record run, in milliseconds. It keeps the run
 * below the request rate limit of the provider.
 */
export const JUDGE_REQUEST_DELAY_MS = 8000;

/** The request plan of a live judge run for one judge model (ROADMAP section 5.4). */
export interface JudgePlan {
  readonly model: string;
  /** The turns with the route "judge". */
  readonly turns: number;
  /** The turns with a response in the judge recordings. They need no request. */
  readonly cached: number;
  /** The requests of the run: `turns` - `cached`. */
  readonly planned: number;
  /** The remaining requests that the run needs: planned + 10% + 1 (`requiredRequests`). */
  readonly required: number;
}

interface JudgeTurnWork {
  readonly turnIndex: number;
  readonly input: JudgeInput;
  /** The recorded response of the turn, or `null` if the turn needs a request. */
  readonly cached: RecordingEntry | null;
}

interface ScenarioWork {
  readonly scenario: ScenarioSummary;
  readonly file: string;
  readonly turns: readonly JudgeTurnWork[];
}

/**
 * Finds the turns of the suite that go to the judge, and the recorded response of each turn. One
 * recorded entry serves one turn. A judge recording file that is not valid gives no recorded response.
 * A judge recording of a different provider also gives none: the same model name on another provider
 * is a different judge. The request key holds the model, so a different model finds no entry.
 */
async function collectWork(
  suite: SuiteSummary,
  config: JudgeConfig,
  provider: EvalLlmProvider,
  judgeRecordingsDir?: string,
): Promise<ScenarioWork[]> {
  const work: ScenarioWork[] = [];
  for (const scenario of suite.scenarios) {
    const routes = routesOf(scenario);
    if (!routes.includes("judge")) {
      continue;
    }
    const file = judgeRecordingFileFor(scenario.file, judgeRecordingsDir);
    const state = await readJudgeRecording(file);
    const unused = new Map<string, RecordingEntry[]>();
    if (state.kind === "valid" && recordingProviderOf(state.recording) === provider) {
      for (const entry of state.recording.entries) {
        const queue = unused.get(entry.key);
        if (queue === undefined) {
          unused.set(entry.key, [entry]);
        } else {
          queue.push(entry);
        }
      }
    }
    const turns: JudgeTurnWork[] = [];
    routes.forEach((route, turnIndex) => {
      if (route !== "judge") {
        return;
      }
      const input = judgeInputOf(scenario, turnIndex);
      const cached = unused.get(llmRequestKey(judgeRequestOf(config, input)))?.shift() ?? null;
      turns.push({ turnIndex, input, cached });
    });
    work.push({ scenario, file, turns });
  }
  return work;
}

/**
 * Plans the requests of a live judge run. It reads the judge recordings and sends no request. A turn
 * with a recorded response of the same provider and the same model needs no request.
 */
export async function planJudge(suite: SuiteSummary, options: JudgeSuiteOptions = {}): Promise<JudgePlan> {
  const config = options.config ?? resolveJudgeConfig();
  const provider = options.provider ?? "groq";
  const work = await collectWork(suite, config, provider, options.judgeRecordingsDir);
  const all = work.flatMap((scenario) => scenario.turns);
  const turns = all.length;
  const cached = all.filter((turn) => turn.cached !== null).length;
  const planned = turns - cached;
  return { model: config.model, turns, cached, planned, required: requiredRequests(planned) };
}

export interface RecordJudgeOptions extends JudgeSuiteOptions {
  /** The adapter of the judge model. The caller makes it. Its model must be the judge model. */
  readonly adapter: LlmAdapter;
  /** The time of the record run, as an ISO date and time with a UTC offset. */
  readonly recordedAt: string;
  /** The wait between two sent requests. Default: `JUDGE_REQUEST_DELAY_MS`. */
  readonly delayMs?: number;
  /** Default: a real wait with `setTimeout`. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly signal?: AbortSignal;
}

export interface RecordJudgeResult {
  /** The number of calls of `adapter.stream`. */
  readonly requestsSent: number;
  /** The number of new recorded responses. */
  readonly responsesRecorded: number;
  /** The judge recording files that the run wrote. */
  readonly filesWritten: readonly string[];
  /** One line for each request with no complete response. The run stops after the first one. */
  readonly problems: readonly string[];
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Records the judge responses of the turns that `planJudge` counts as planned, in the sequence of
 * the suite. A turn with a recorded response gets no request. Each request goes through a new
 * `LlmRecorder` and `judgeTurn`. The function waits `delayMs` between two sent requests, and sends
 * no more requests after the first request with no complete response.
 *
 * At the end, it writes the judge recording file of each scenario with one or more new responses.
 * The file holds the recorded responses of the judged turns of the scenario, in turn sequence. It
 * names the provider only if the provider is not groq, so a groq file keeps its format. A complete
 * response that is not the strict format is recorded as it is. In a replay, that turn is not judged
 * ("bad_output"). Throws if the model of the adapter is not the judge model.
 */
export async function recordJudge(suite: SuiteSummary, options: RecordJudgeOptions): Promise<RecordJudgeResult> {
  const config = options.config ?? resolveJudgeConfig();
  const provider = options.provider ?? "groq";
  if (options.adapter.model !== config.model) {
    throw new Error(
      `The judge adapter has the model ${options.adapter.model}, but the judge model is ${config.model}. Give an adapter of the judge model.`,
    );
  }
  const delayMs = options.delayMs ?? JUDGE_REQUEST_DELAY_MS;
  const sleep = options.sleep ?? realSleep;
  // Find the recorded responses of all turns first, so that a run that stops early keeps them.
  const work = await collectWork(suite, config, provider, options.judgeRecordingsDir);

  let requestsSent = 0;
  let stopped = false;
  const problems: string[] = [];
  const fresh = new Map<ScenarioWork, Map<number, RecordingEntry>>();

  for (const scenarioWork of work) {
    for (const turn of scenarioWork.turns) {
      if (stopped) {
        break;
      }
      if (turn.cached !== null) {
        continue;
      }
      if (requestsSent > 0) {
        await sleep(delayMs);
      }
      const label = `Scenario ${scenarioWork.scenario.id}, turn ${turn.turnIndex + 1}`;
      if (options.signal?.aborted === true) {
        problems.push(`${label}: the run was aborted before the request.`);
        stopped = true;
        break;
      }
      const recorder = new LlmRecorder({ scenarioId: scenarioWork.scenario.id });
      try {
        await judgeTurn(recorder.wrap(options.adapter), turn.input, options.signal);
      } catch {
        // The recorder keeps the problem of a stream that is not complete.
      }
      requestsSent += recorder.requestCount;
      const entry = recorder.problems.length === 0 ? recorder.toRecording(options.recordedAt).entries[0] : undefined;
      if (entry === undefined) {
        problems.push(`${label}: ${recorder.problems[0] ?? "the judge gave no response"}`);
        stopped = true;
        break;
      }
      let entries = fresh.get(scenarioWork);
      if (entries === undefined) {
        entries = new Map();
        fresh.set(scenarioWork, entries);
      }
      entries.set(turn.turnIndex, entry);
    }
    if (stopped) {
      break;
    }
  }

  const filesWritten: string[] = [];
  let responsesRecorded = 0;
  for (const scenarioWork of work) {
    const entries = fresh.get(scenarioWork);
    if (entries === undefined || entries.size === 0) {
      continue;
    }
    responsesRecorded += entries.size;
    const allEntries: RecordingEntry[] = [];
    for (const turn of scenarioWork.turns) {
      const entry = turn.cached ?? entries.get(turn.turnIndex);
      if (entry !== undefined) {
        allEntries.push(entry);
      }
    }
    await writeRecording(scenarioWork.file, {
      version: RECORDING_VERSION,
      scenarioId: scenarioWork.scenario.id,
      recordedAt: options.recordedAt,
      ...(provider === "groq" ? {} : { provider }),
      entries: allEntries,
    });
    filesWritten.push(scenarioWork.file);
  }

  return { requestsSent, responsesRecorded, filesWritten, problems };
}
