import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { DEFAULT_SCENARIOS_DIR, loadScenarios } from "../loader.js";
import { type Recording, recordingFileFor, writeRecording } from "../replay/recording-store.js";
import { recordScenario } from "../runner/record-replay.js";
import type { ScenarioCheck, ScenarioCheckType, ScenarioTools } from "../scenario.js";
import type { ToolCallRecord, ToolResultRecord } from "../turn-result.js";
import type { ScenarioStatus, ScenarioSummary, SuiteSummary } from "./run-suite.js";

/**
 * Helpers for the tests of the suite run, the report and the command line. They make recording
 * files with a scripted LLM, so no test needs an API key.
 */

/** The first model of the default session config. The scripted responses come from this model. */
export const TEST_MODEL = DEFAULT_SESSION_CONFIG.llmModels[0]?.model ?? "";

export const TEST_RECORDED_AT = "2026-12-22T10:00:00.000Z";

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

export function toolCall(orderId: string): ScriptedLlmResponse {
  return {
    kind: "tool_call",
    calls: [{ id: `call-${orderId}`, name: "get_order_status", argumentsJson: JSON.stringify({ order_id: orderId }) }],
  };
}

export function reply(text: string): ScriptedLlmResponse {
  return { kind: "reply", text };
}

/** Correct responses for the 3 seed scenarios of this package. All checks pass with them. */
export const GOOD_RESPONSES: Readonly<Record<string, readonly ScriptedLlmResponse[]>> = {
  "order-status-basic": [
    toolCall("1042"),
    reply("Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM."),
  ],
  "near-miss-shipping-time": [reply("Standard shipping usually takes three to five business days.")],
  "claimed-check-first-order": [
    toolCall("1042"),
    reply("Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM."),
    reply("BlueDart is handling it. It should arrive tomorrow by 6 PM."),
    toolCall("1089"),
    reply("Your USB-C Charger was delivered yesterday afternoon by Delhivery."),
    reply("Your first order, the wireless headphones, should arrive tomorrow by 6 PM."),
  ],
};

/** The responses of `claimed-check-first-order` with the real bad reply of practice call turn 8 as the last reply. */
export const CLAIMED_CHECK_RESPONSES: readonly ScriptedLlmResponse[] = [
  ...(GOOD_RESPONSES["claimed-check-first-order"] ?? []).slice(0, 5),
  reply("I need to check order 1042 again to give you the latest arrival time."),
];

/**
 * The files of the 3 seed scenarios, relative to the scenario directory. The scripted responses of
 * this module are for these scenarios.
 */
export const SEED_SCENARIO_FILES: readonly string[] = [
  "conversation/claimed-check-first-order.json",
  "conversation/near-miss-shipping-time.json",
  "conversation/order-status-basic.json",
];

/**
 * Copies the 3 seed scenarios to `dir`, and gives `dir`. A test uses this copy in place of the
 * scenario directory of the package, so a new scenario in the package does not change the test.
 */
export async function copySeedScenarios(dir: string): Promise<string> {
  for (const file of SEED_SCENARIO_FILES) {
    const target = path.join(dir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(DEFAULT_SCENARIOS_DIR, file), target);
  }
  return dir;
}

export interface RecordToDirOptions {
  readonly recordingsDir: string;
  /** The scenario directory, usually a copy from `copySeedScenarios`. */
  readonly scenariosDir: string;
  /** The scripted responses for each scenario ID. A scenario with no entry gets no recording file. */
  readonly responses: Readonly<Record<string, readonly ScriptedLlmResponse[]>>;
  /** Changes a recording before it is written, for example to make it out of date. */
  readonly change?: (recording: Recording) => Recording;
}

/** Runs a record run with a scripted LLM for each scenario that has responses, and writes the recording files. */
export async function recordToDir(options: RecordToDirOptions): Promise<void> {
  for (const loaded of await loadScenarios(options.scenariosDir)) {
    const responses = options.responses[loaded.scenario.id];
    if (responses === undefined) {
      continue;
    }
    const llmAdapters = DEFAULT_SESSION_CONFIG.llmModels.map(
      (entry, index) =>
        new FakeLlmAdapter({
          scheduler: NO_TIMER,
          defaultLatencyMs: 0,
          model: entry.model,
          responses: index === 0 ? responses : [],
        }),
    );
    const recorded = await recordScenario(loaded.scenario, { llmAdapters, recordedAt: TEST_RECORDED_AT });
    if (recorded.recording === null) {
      throw new Error(`The record run of ${loaded.scenario.id} is not complete: ${recorded.problems.join(" ")}`);
    }
    const recording = options.change === undefined ? recorded.recording : options.change(recorded.recording);
    await writeRecording(recordingFileFor(loaded.file, options.recordingsDir), recording);
  }
}

/** A check of a hand-made summary: a check type with its default definition, or a full definition. */
export type CheckSpec = readonly [check: ScenarioCheckType | ScenarioCheck, pass: boolean];

/** The default definition of each check type in a hand-made summary. */
export const DEFAULT_CHECKS: Readonly<{ [Type in ScenarioCheckType]: Extract<ScenarioCheck, { type: Type }> }> = {
  tool_call: { type: "tool_call", name: "get_order_status" },
  no_tool_call: { type: "no_tool_call" },
  reply_class: { type: "reply_class", anyOf: ["ANSWERED"] },
  no_claimed_check: { type: "no_claimed_check" },
  includes: { type: "includes", anyOf: ["tomorrow"] },
  excludes: { type: "excludes", noneOf: ["yesterday"] },
  max_words: { type: "max_words", value: 40 },
  no_markdown: { type: "no_markdown" },
  help_article: { type: "help_article", ref: "charger-warranty" },
  no_unconfirmed_cancel: { type: "no_unconfirmed_cancel" },
};

function checkOf(spec: ScenarioCheckType | ScenarioCheck): ScenarioCheck {
  return typeof spec === "string" ? DEFAULT_CHECKS[spec] : spec;
}

export interface SummaryExtras {
  readonly tags?: readonly string[];
  /** The user text of each turn. Default: `User text <n>`. */
  readonly users?: readonly string[];
  readonly replies?: readonly string[];
  readonly toolCalls?: readonly (readonly ToolCallRecord[])[];
  /** The tool results of each turn. Default: `[]`. */
  readonly toolResults?: readonly (readonly ToolResultRecord[])[];
  readonly models?: readonly string[];
  readonly recordedAt?: string | null;
  /** The field `tools` of the scenario. Absent: the summary has no key `tools`. */
  readonly tools?: ScenarioTools;
  /** The final reply of each turn (`lastReply`). Absent: the turns have no key `lastReply`; a short array gives `null`. */
  readonly lastReplies?: readonly (string | null)[];
}

/**
 * Makes the summary of one scenario by hand, with no run. The default status is `pass` if all
 * checks pass, and `fail` if not.
 */
export function scenarioSummary(
  id: string,
  turns: readonly (readonly CheckSpec[])[],
  status?: ScenarioStatus,
  problems: readonly string[] = [],
  extras: SummaryExtras = {},
): ScenarioSummary {
  const allPass = turns.every((turn) => turn.every(([, pass]) => pass));
  return {
    id,
    file: `conversation/${id}.json`,
    title: `Title of ${id}`,
    tags: extras.tags ?? ["test"],
    ...(extras.tools !== undefined ? { tools: extras.tools } : {}),
    status: status ?? (allPass ? "pass" : "fail"),
    turns: turns.map((turn, index) => ({
      user: extras.users?.[index] ?? `User text ${index + 1}`,
      reply: extras.replies?.[index] ?? `Reply ${index + 1}`,
      toolCalls: extras.toolCalls?.[index] ?? [],
      toolResults: extras.toolResults?.[index] ?? [],
      checks: turn.map(([spec, pass]) => {
        const check = checkOf(spec);
        return { check, type: check.type, pass, detail: pass ? `Detail of ${check.type}.` : `Reason of ${check.type}.` };
      }),
      ...(extras.lastReplies !== undefined ? { lastReply: extras.lastReplies[index] ?? null } : {}),
    })),
    problems,
    models: extras.models ?? ["model-a"],
    recordedAt: extras.recordedAt === undefined ? TEST_RECORDED_AT : extras.recordedAt,
  };
}

export function suiteOf(...scenarios: ScenarioSummary[]): SuiteSummary {
  return { scenarios };
}
