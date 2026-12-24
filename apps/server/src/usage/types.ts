/**
 * Usage types for the cost of each call. Types and pure code only.
 */

export const USAGE_STAGES = ["stt", "llm", "tts"] as const;
export type UsageStage = (typeof USAGE_STAGES)[number];

/**
 * Usage counters of one turn, stage, adapter and model.
 * - sttAudioMs: audio that the runtime sent to STT, in ms.
 * - llmPromptTokens / llmCompletionTokens: tokens from the usage report of the LLM.
 * - llmRequests: LLM requests that ended.
 * - llmRequestsWithoutUsage: LLM requests that ended with no usage report.
 * - ttsChars: characters of the text that the pipeline sent to TTS.
 */
export interface UsageCounters {
  readonly sttAudioMs: number;
  readonly llmPromptTokens: number;
  readonly llmCompletionTokens: number;
  readonly llmRequests: number;
  readonly llmRequestsWithoutUsage: number;
  readonly ttsChars: number;
}

export const ZERO_USAGE_COUNTERS: UsageCounters = Object.freeze({
  sttAudioMs: 0,
  llmPromptTokens: 0,
  llmCompletionTokens: 0,
  llmRequests: 0,
  llmRequestsWithoutUsage: 0,
  ttsChars: 0,
});

/**
 * adapter: the `name` field of the STT, LLM or TTS adapter.
 * model: `LlmAdapter.model` for stage "llm", and "" for "stt" and "tts".
 */
export interface UsageKey {
  readonly turnId: number;
  readonly stage: UsageStage;
  readonly adapter: string;
  readonly model: string;
}

/**
 * The source of an STT or TTS quantity.
 * - adapter: the adapter reported the quantity that its provider bills.
 * - pipeline: the runtime counted the quantity (audio sent to STT, text sent to TTS).
 */
export type UsageSource = "adapter" | "pipeline";

/**
 * A mark says that the adapter reported the quantity of that stage.
 * No mark: the source is "pipeline". A row never has a mark with the value
 * undefined or "pipeline": the property is absent.
 */
export interface UsageSourceMarks {
  readonly sttSource?: "adapter";
  readonly ttsSource?: "adapter";
}

export type TurnUsageRow = UsageKey & UsageCounters & UsageSourceMarks;
export type UsageDelta = UsageKey & Partial<UsageCounters> & UsageSourceMarks;

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Sort order: turnId ascending, then stage (stt, llm, tts), then adapter, then model.
 */
export function compareUsageKeys(a: UsageKey, b: UsageKey): number {
  if (a.turnId !== b.turnId) return a.turnId < b.turnId ? -1 : 1;
  const stageDiff = USAGE_STAGES.indexOf(a.stage) - USAGE_STAGES.indexOf(b.stage);
  if (stageDiff !== 0) return stageDiff;
  const adapterDiff = compareStrings(a.adapter, b.adapter);
  if (adapterDiff !== 0) return adapterDiff;
  return compareStrings(a.model, b.model);
}
