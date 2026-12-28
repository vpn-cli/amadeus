import type { TurnPolicyConfig } from "../../vad/turn-policy.js";

/**
 * The types of the turn detector config (docs/turn-policy.md).
 *
 * The loader is loadTurnDetectorConfig in adapters/factory.ts: only the factory
 * reads the selection variable of the detector. This file reads no variable.
 */

/** The detector of the call. "off" gives the fixed wait of the VAD segmenter. */
export type TurnDetectorName = "off" | "text-rule" | "smart-turn";

export interface TurnDetectorConfig {
  readonly detector: TurnDetectorName;
  /** The end-of-turn policy. Its default is DEFAULT_TURN_POLICY_CONFIG. */
  readonly policy: TurnPolicyConfig;
  /** The time limit of one score call, in ms. */
  readonly scoreTimeoutMs: number;
}

/**
 * The default time limit of one score call, in ms. It is only a safe default:
 * no production value is selected.
 */
export const DEFAULT_TURN_DETECTOR_TIMEOUT_MS = 300;

/** The maximum time limit of one score call, in ms. */
export const MAX_TURN_DETECTOR_TIMEOUT_MS = 10_000;
