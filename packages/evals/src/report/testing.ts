import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { loadScenarios } from "../loader.js";
import { type Recording, recordingFileFor, writeRecording } from "../replay/recording-store.js";
import { recordScenario } from "../runner/record-replay.js";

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

export interface RecordToDirOptions {
  readonly recordingsDir: string;
  /** Default: the scenario directory of this package. */
  readonly scenariosDir?: string;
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
