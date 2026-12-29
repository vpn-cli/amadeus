import type { LlmAdapter, LlmMessage, LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import type { LlmStreamWithMeta } from "../replay/replay-llm.js";
import { type EvalPacing, runScenario } from "../runner/run-scenario.js";
import { resolveToolProfile } from "../runner/tool-profile.js";
import type { Scenario, ScenarioCheckType } from "../scenario.js";
import { median, percentileNearestRank } from "../turn-taking/stats.js";
import { TEACHER_PROMPT_VERSION, teacherSessionConfig, TRAINING_TOOLS } from "./generate.js";
import { STUDENT_SYSTEM_PROMPT, studentSystemPrompt } from "./student-prompt.js";

/**
 * The eval of a local model for `finetune eval`: the tool-call cases of an eval set, one time with the
 * full voice-v4 prompt and one time with the student prompt.
 */

/** The gate for the first token of a request with no prompt cache, in milliseconds (docs/fine-tune.md). */
export const COLD_FIRST_TOKEN_LIMIT_MS = 900;

/** A turn is a tool-call case if it has one or more of these checks. */
const TOOL_CHECKS: ReadonlySet<ScenarioCheckType> = new Set<ScenarioCheckType>([
  "tool_call",
  "no_tool_call",
  "help_article",
  "no_unconfirmed_cancel",
]);

function isToolCase(turn: Scenario["turns"][number]): boolean {
  return turn.checks.some((check) => TOOL_CHECKS.has(check.type));
}

export type EvalPromptName = "full" | "student";

export function evalSystemPrompt(name: EvalPromptName): string {
  return name === "full" ? resolveToolProfile(TRAINING_TOOLS, TEACHER_PROMPT_VERSION).systemPrompt : STUDENT_SYSTEM_PROMPT;
}

const PROBE_CONTEXT = "Current local time: Thursday, 15 January 2026, 10:00 AM (Asia/Kolkata).";

function requestMessages(systemPrompt: string, user: string): readonly LlmMessage[] {
  return [
    { role: "system", content: systemPrompt },
    { role: "system", content: PROBE_CONTEXT },
    { role: "user", content: user },
  ];
}

/**
 * Sends one request that needs a tool call. Gives `null` if the server gives a structured tool call.
 * Else gives one line with the probable cause. The tool choice is `auto`: with `required`, a server can
 * force the form of a call, and then the probe does not find a wrong chat template.
 */
export async function probeToolCalls(adapter: LlmAdapter): Promise<string | null> {
  const { toolDefinitions } = resolveToolProfile(TRAINING_TOOLS, TEACHER_PROMPT_VERSION);
  const messages = requestMessages(evalSystemPrompt("full"), "Where is my order 5120?");
  let text = "";
  try {
    for await (const event of adapter.stream(messages, toolDefinitions, new AbortController().signal)) {
      if (event.type === "tool_call") {
        return null;
      }
      text += event.type === "token" ? event.text : "";
    }
  } catch (err) {
    return `The probe request failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  const start = JSON.stringify(text.replace(/\s+/g, " ").trim().slice(0, 80));
  return `The server gave no structured tool call, so its chat template is probably wrong. Start llama-server with --jinja and the template of the base model. The reply starts with ${start}.`;
}

export interface RequestMeasure {
  /** The time to the first text token. `null` if the reply starts with a tool call. */
  readonly firstTokenMs: number | null;
  /** The prompt tokens of the usage data. `null` if the server gives none. */
  readonly promptTokens: number | null;
}

/**
 * Measures each request of an adapter. The server adapter gives a tool call only when the call is
 * complete, so the time of a tool call is not a first-token time.
 */
export function measuredAdapter(inner: LlmAdapter, now: () => number, measures: RequestMeasure[]): LlmAdapter {
  async function* stream(...args: Parameters<LlmStreamWithMeta>): AsyncGenerator<LlmStreamEvent> {
    const start = now();
    let first: { readonly ms: number; readonly text: boolean } | null = null;
    let promptTokens: number | null = null;
    for await (const event of (inner.stream as LlmStreamWithMeta).call(inner, ...args)) {
      if (event.type === "done") {
        promptTokens = event.usage?.promptTokens ?? null;
      } else {
        first ??= { ms: now() - start, text: event.type === "token" };
      }
      if (event.type === "done") {
        measures.push({ firstTokenMs: first?.text === true ? first.ms : null, promptTokens });
      }
      yield event;
    }
  }
  return { name: inner.name, model: inner.model, stream };
}

export interface ValueSummary {
  readonly n: number;
  readonly median: number | null;
  readonly p90: number | null;
}

function summarize(values: readonly (number | null)[]): ValueSummary {
  const known = values.filter((value) => value !== null);
  return { n: known.length, median: median(known), p90: percentileNearestRank(known, 90) };
}

export interface PromptEvalResult {
  readonly prompt: EvalPromptName;
  readonly passed: number;
  /** The number of turns that are tool-call cases. */
  readonly cases: number;
  /** One line for each failed case. */
  readonly failures: readonly string[];
  readonly firstToken: ValueSummary;
  readonly coldFirstToken: ValueSummary;
  readonly promptTokens: ValueSummary;
}

export interface LocalEvalOptions {
  readonly adapter: LlmAdapter;
  readonly scenarios: readonly Scenario[];
  readonly prompt: EvalPromptName;
  readonly coldRuns: number;
  /** Gives a different text for each cold request. */
  readonly nonce: () => string;
  readonly now: () => number;
  readonly pacing: EvalPacing;
}

/** Runs the scenarios that have a tool-call case, and the cold requests, with one prompt. */
export async function evalPrompt(options: LocalEvalOptions): Promise<PromptEvalResult> {
  const { adapter, now, prompt } = options;
  const systemPrompt = evalSystemPrompt(prompt);
  const { toolDefinitions } = resolveToolProfile(TRAINING_TOOLS, TEACHER_PROMPT_VERSION);

  const cold: RequestMeasure[] = [];
  const coldAdapter = measuredAdapter(adapter, now, cold);
  for (let run = 0; run < options.coldRuns; run += 1) {
    // A different start of the prompt removes the prompt cache of the server for the full request.
    const messages = requestMessages(`Call ${options.nonce()}.\n${systemPrompt}`, "Hello, can you hear me?");
    for await (const event of coldAdapter.stream(messages, toolDefinitions, new AbortController().signal)) {
      void event;
    }
  }

  const measures: RequestMeasure[] = [];
  const evalAdapter = measuredAdapter(adapter, now, measures);
  const failures: string[] = [];
  let cases = 0;
  for (const scenario of options.scenarios.filter(({ turns }) => turns.some(isToolCase))) {
    const run = await runScenario(scenario, {
      llmAdapters: [evalAdapter],
      config: teacherSessionConfig(adapter.model),
      promptVersion: TEACHER_PROMPT_VERSION,
      pacing: options.pacing,
      // Each prompt has the text only of the tools of the scenario. The runner makes the full prompt.
      ...(prompt === "student"
        ? { systemPrompt: studentSystemPrompt(scenario.tools ?? { helpSearch: false, actionTool: false }) }
        : {}),
    });
    scenario.turns.forEach((turn, index) => {
      if (!isToolCase(turn)) {
        return;
      }
      cases += 1;
      const result = run.turns[index];
      if (result?.pass !== true) {
        const reasons = [
          ...(result?.problems ?? ["The turn did not run."]),
          ...(result?.outcomes ?? []).filter((outcome) => !outcome.pass).map((outcome) => outcome.detail),
        ];
        failures.push(`${scenario.id} turn ${index + 1}: ${reasons.join(" ")}`);
      }
    });
  }

  return {
    prompt,
    passed: cases - failures.length,
    cases,
    failures,
    firstToken: summarize(measures.map((measure) => measure.firstTokenMs)),
    coldFirstToken: summarize(cold.map((measure) => measure.firstTokenMs)),
    promptTokens: summarize(measures.map((measure) => measure.promptTokens)),
  };
}

function valueText(summary: ValueSummary, unit: string, item: string, digits: number): string {
  return summary.median === null || summary.p90 === null
    ? `no value (n = 0 ${item})`
    : `median ${summary.median.toFixed(digits)} ${unit}, p90 ${summary.p90.toFixed(digits)} ${unit} (n = ${summary.n} ${item})`;
}

/** The report of one prompt. */
export function formatPromptEval(result: PromptEvalResult): readonly string[] {
  const rate = result.cases === 0 ? "no case" : `${((100 * result.passed) / result.cases).toFixed(1)} %`;
  const cold = result.coldFirstToken.median;
  return [
    `Prompt: ${result.prompt}`,
    ...result.failures.map((failure) => `  fail ${failure}`),
    `  Tool-call cases: ${result.passed} of ${result.cases} pass, ${rate} (n = ${result.cases} turns)`,
    `  First token, text replies: ${valueText(result.firstToken, "ms", "requests", 1)}`,
    `  First token, no prompt cache: ${valueText(result.coldFirstToken, "ms", "requests", 1)}`,
    ...(cold === null
      ? []
      : [`  Limit of ${COLD_FIRST_TOKEN_LIMIT_MS} ms for the median with no prompt cache: ${cold <= COLD_FIRST_TOKEN_LIMIT_MS ? "pass" : "fail"}`]),
    `  Prompt tokens: ${valueText(result.promptTokens, "tokens", "requests", 0)}`,
  ];
}
