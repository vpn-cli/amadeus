import { DEFAULT_SEGMENTER_CONFIG } from "./segmenter.js";

/**
 * Pure end-of-turn policy.
 *
 * It maps the silence time after the last voiced window and an optional
 * detector score to an end-of-turn decision. With no score, the decision is
 * the fixed wait of the server segmenter (`endSilenceMs`).
 *
 * No runtime module calls this function yet. A detector in the runtime needs
 * the proposed `TurnDetector` interface (see docs/turn-policy.md).
 */

export type TurnDecision = "end" | "wait";

export interface TurnPolicyConfig {
  /** The fixed wait in ms: for no score, and for a score between the two thresholds. */
  readonly endSilenceMs: number;
  /** A score >= this value means a complete turn. */
  readonly completeThreshold: number;
  /** The wait in ms for a complete turn. */
  readonly completeSilenceMs: number;
  /** A score <= this value means an incomplete turn. */
  readonly incompleteThreshold: number;
  /** The wait in ms for an incomplete turn. */
  readonly incompleteSilenceMs: number;
}

/**
 * The default policy. Its 3 waits are equal to the fixed wait of the segmenter,
 * so each score gives the decision of no score. No production value is selected.
 */
export const DEFAULT_TURN_POLICY_CONFIG: TurnPolicyConfig = {
  endSilenceMs: DEFAULT_SEGMENTER_CONFIG.endSilenceMs,
  completeThreshold: 0.7,
  completeSilenceMs: DEFAULT_SEGMENTER_CONFIG.endSilenceMs,
  incompleteThreshold: 0.3,
  incompleteSilenceMs: DEFAULT_SEGMENTER_CONFIG.endSilenceMs,
};

function assertValidConfig(config: TurnPolicyConfig): void {
  const {
    endSilenceMs,
    completeThreshold,
    completeSilenceMs,
    incompleteThreshold,
    incompleteSilenceMs,
  } = config;

  const fields: readonly (readonly [string, number])[] = [
    ["endSilenceMs", endSilenceMs],
    ["completeThreshold", completeThreshold],
    ["completeSilenceMs", completeSilenceMs],
    ["incompleteThreshold", incompleteThreshold],
    ["incompleteSilenceMs", incompleteSilenceMs],
  ];
  for (const [name, value] of fields) {
    if (!Number.isFinite(value)) {
      throw new RangeError(`${name} must be a finite number, got ${value}`);
    }
  }

  if (
    !(
      incompleteThreshold >= 0 &&
      incompleteThreshold < completeThreshold &&
      completeThreshold <= 1
    )
  ) {
    throw new RangeError(
      `Invalid thresholds: incomplete=${incompleteThreshold}, complete=${completeThreshold} (need 0 <= incomplete < complete <= 1)`,
    );
  }

  if (
    !(
      completeSilenceMs >= 0 &&
      completeSilenceMs <= endSilenceMs &&
      endSilenceMs <= incompleteSilenceMs
    )
  ) {
    throw new RangeError(
      `Invalid waits: complete=${completeSilenceMs}, end=${endSilenceMs}, incomplete=${incompleteSilenceMs} (need 0 <= complete <= end <= incomplete)`,
    );
  }
}

function assertValidScore(score: number | null): void {
  if (score === null) {
    return;
  }
  if (!Number.isFinite(score) || score < 0 || score > 1) {
    throw new RangeError(
      `score must be null or a finite number from 0 to 1, got ${score}`,
    );
  }
}

/**
 * The silence in ms that the policy needs before it ends the turn.
 * `score` is the probability, from 0 to 1, that the user turn is complete.
 * `null` means no score.
 */
export function requiredSilenceMs(
  score: number | null,
  config: TurnPolicyConfig = DEFAULT_TURN_POLICY_CONFIG,
): number {
  assertValidConfig(config);
  assertValidScore(score);

  if (score === null) {
    return config.endSilenceMs;
  }
  if (score >= config.completeThreshold) {
    return config.completeSilenceMs;
  }
  if (score <= config.incompleteThreshold) {
    return config.incompleteSilenceMs;
  }
  return config.endSilenceMs;
}

/**
 * The end-of-turn decision: "end" if the silence is at least the required
 * silence for the score. If not, "wait".
 */
export function decideEndOfTurn(
  silenceMs: number,
  score: number | null,
  config: TurnPolicyConfig = DEFAULT_TURN_POLICY_CONFIG,
): TurnDecision {
  if (!Number.isFinite(silenceMs) || silenceMs < 0) {
    throw new RangeError(
      `silenceMs must be a finite number >= 0, got ${silenceMs}`,
    );
  }
  return silenceMs >= requiredSilenceMs(score, config) ? "end" : "wait";
}
