# End-of-turn policy and text-rule baseline

This doc describes the end-of-turn policy, the text rule and the eval that measures them. It is part 1 of roadmap Phase 3 (`docs/ROADMAP.md`, section 7).

## Status

- The policy is `decideEndOfTurn` in `apps/server/src/vad/turn-policy.ts`. It is a pure function.
- The text rule is `scoreTurnText` in `apps/server/src/pipeline/turn-text-rule.ts`. It is a pure function and the baseline detector.
- The eval is `sweepTurnPolicy` in `packages/evals/src/turn-taking/policy-sweep.ts`.
- No module of `apps/server/src/runtime`, `apps/server/src/session` or `apps/server/src/adapters` calls the new code.
- The server uses the fixed wait: `endSilenceMs` 550 of `DEFAULT_SEGMENTER_CONFIG` in `apps/server/src/vad/segmenter.ts`.
- `SileroVadSegmenter` in `apps/server/src/adapters/vad/silero.ts` drives the segmenter with this fixed wait.
- No production value is selected.
- The eval set has 6 turns and 1 labeled pause. This set is too small for a decision.

## Policy

The policy maps the silence time and a detector score to a decision. The decision is "end" or "wait".

- `requiredSilenceMs(score, config)` gives the silence in ms that the policy needs before it ends the turn.
- `decideEndOfTurn(silenceMs, score, config)` gives "end" if `silenceMs` is equal to or more than `requiredSilenceMs`. If not, it gives "wait".
- The score is the probability, from 0 to 1, that the user turn is complete. The value `null` means no score.

The config has 5 fields:

| Field | Meaning | Value in `DEFAULT_TURN_POLICY_CONFIG` |
|---|---|---:|
| `endSilenceMs` | The fixed wait in ms. | 550 |
| `completeThreshold` | A score at or above this value means a complete turn. | 0.7 |
| `completeSilenceMs` | The wait in ms for a complete turn. | 550 |
| `incompleteThreshold` | A score at or below this value means an incomplete turn. | 0.3 |
| `incompleteSilenceMs` | The wait in ms for an incomplete turn. | 550 |

The rules of `requiredSilenceMs`:

1. If there is no score (`null`), the wait is `endSilenceMs`.
2. If the score is at or above `completeThreshold`, the wait is `completeSilenceMs`.
3. If the score is at or below `incompleteThreshold`, the wait is `incompleteSilenceMs`.
4. If the score is between the two thresholds, the wait is `endSilenceMs`.

Properties of the policy:

- With no score, the decision is equal to the fixed wait of the server. A property test shows this.
- A longer silence never changes "end" to "wait".
- In `DEFAULT_TURN_POLICY_CONFIG`, the 3 waits are equal to `endSilenceMs` of `DEFAULT_SEGMENTER_CONFIG`. Thus each score gives the decision of no score.
- The thresholds 0.7 and 0.3 are not tuned.
- A config is valid only if `0 <= incompleteThreshold < completeThreshold <= 1`.
- A config is valid only if `0 <= completeSilenceMs <= endSilenceMs <= incompleteSilenceMs`.
- An invalid config, an invalid score or an invalid silence time causes a `RangeError`.

## Text rule

`scoreTurnText(transcript)` gives a score for a partial transcript, and the name of the rule that gave it. The function examines the rules in the sequence of the table. The first rule that applies gives the result.

| Rule | Score | Example | When the rule applies |
|---|---|---|---|
| `empty` | no score (`null`) | `""` | The text has no letter and no digit. |
| `open_punctuation` | 0 | `I want to check my order,` | The text ends with a comma, a semicolon, a colon, a hyphen or an ellipsis. |
| `terminal_punctuation` | 1 | `What time is it right now?` | The text ends with a period, a question mark or an exclamation mark. |
| `filler` | 0 | `I want to um` | The last word is a filler word, for example um or uh. |
| `dangling_word` | 0 | `My order number is` | The last word needs more words, for example is, the, to or my. |
| `no_rule` | 0.5 | `My order number is 1042` | No other rule applies. |

Example: `My order number is` gives the rule `dangling_word` and the score 0. Thus the turn is not complete.

The text rule gives only 4 results: 1, 0.5, 0 or no score. With the thresholds 0.7 and 0.3, the score 0.5 and no score give the fixed wait.

The word lists are `TURN_TEXT_FILLER_WORDS` and `TURN_TEXT_DANGLING_WORDS`. The rule names are `TURN_TEXT_RULES`.

## Eval

The eval is `sweepTurnPolicy` in `packages/evals/src/turn-taking/policy-sweep.ts`. It runs the policy with the text rule on the labeled clips of the turn-taking eval.

- The transcript at the time `t` is the text of the labels of the turn that end at or before `t + 100` ms. The function `transcriptAt` makes this text.
- The labels come from the files `fixtures/audio/*.labels.txt`. No STT runs.
- The silence starts after the last window with a probability of `offsetThreshold` (0.35) or more.
- At each window of silence, the policy gets the silence and the text rule score of the transcript at that time.
- The first row is the fixed wait: no detector and `DEFAULT_TURN_POLICY_CONFIG`.
- The other rows use the text rule. `completeSilenceMs` is 256, 384 or 448. `incompleteSilenceMs` is 768, 1024, 1536 or 2048.
- For each row, the eval gives the pauses cut, the turns cut, the in-label cutoffs, the wait median and p90, and the missed ends.
- The eval also gives the text rule result at each labeled pause and at each turn end.

To write the report, run `pnpm eval:turn-taking --write`. The command writes the section `End of turn: policy with the text rule` of `docs/turn-taking-report.md`. Read the results there. This doc does not copy them.

The tests of the policy and the text rule:

- `pnpm -C apps/server exec vitest run src/vad/turn-policy.test.ts src/vad/turn-policy.property.test.ts src/pipeline/turn-text-rule.test.ts`
- `pnpm -C packages/evals exec vitest run src/turn-taking/policy-sweep.test.ts`

## Limits

- The label text replaces the partial transcript of a live STT.
- The label text has no STT delay. A live STT gives a partial transcript later than the end of the words.
- A person typed the punctuation of the labels. The text rule reads this punctuation.
- The production STT is Deepgram Nova-3 with `interim_results` and `smart_format` (`apps/server/src/adapters/stt/deepgram.ts`). Thus a live partial transcript can have punctuation, but nobody measured it.
- In the eval, the transcript changes only at the end of a label. A live partial transcript can change in the middle of a word.
- End punctuation wins over a dangling word. For example, `My order number is.` gives the rule `terminal_punctuation` and the score 1.
- The set has 6 turns and 1 labeled pause. Do not use a rate of this set for a decision.
- The thresholds 0.7 and 0.3 are not tuned.

## Human step: the TurnDetector interface

This change is not in the code. It needs approval from Vipin.

A detector in the runtime needs a new `TurnDetector` interface in `apps/server/src/adapters/types.ts`. That file is a human-owned contract. Roadmap section 11 lists this change for Phase 3. Vipin must approve the change before a detector goes into the runtime.

The proposed change:

```ts
// Proposal for apps/server/src/adapters/types.ts. It is not in the code.

// In STAGE_ERROR_CODES, below the VAD codes:
//   TURN_DETECTOR_ERROR: "turn_detector_error",

// --- Turn detector ---
export interface TurnDetectorCapabilities {
  /** True if the detector reads the mic audio. False if it reads only the transcript. */
  readonly audio: boolean;
}

export interface TurnDetectorInput {
  readonly turnId: number;
  /** The newest partial transcript of the turn. An empty string if the STT gave no text. */
  readonly transcript: string;
  /** The time in ms from the end of the last voiced VAD window to this request. */
  readonly silenceMs: number;
}

export interface TurnDetectorSession {
  startTurn(turnId: number): void;
  /** One mic frame of the turn: 640 B PCM16LE mono 16 kHz. The runtime calls it only if capabilities.audio is true. */
  push?(pcm16Frame640B: Uint8Array): void;
  /**
   * Gives the probability, from 0 to 1, that the user turn is complete.
   * null means no score. The policy then uses the fixed wait.
   * The call stops promptly when signal aborts.
   */
  score(input: TurnDetectorInput, signal: AbortSignal): Promise<number | null>;
  close(): Promise<void>;
}

export interface TurnDetectorAdapter {
  readonly name: string;
  readonly capabilities: TurnDetectorCapabilities;
  open(): Promise<TurnDetectorSession>;
}
```

Rules of the proposal:

- The proposal does not change `AdapterStage`. It does not change `packages/protocol`.
- A detector error has the stage "vad" and the code "turn_detector_error". The runtime then uses the fixed wait.
- Each `score` call takes the AbortSignal of the turn. The call stops promptly when the turn aborts.
- A detector in the runtime is a new pipeline stage. It records a mark in `apps/server/src/metrics/turn-timer.ts`.
- Vendor code stays in `apps/server/src/adapters/<kind>/<vendor>.ts`. Code outside the adapters will import only the interface.
- After approval, the runtime will give the result of `score` to `decideEndOfTurn`. The fixed wait stays as the fallback.

## Work that is not done

- The `TurnDetector` interface in the code. It needs approval from Vipin.
- The policy in the runtime.
- The spikes for Smart Turn and Deepgram Flux.
- Barge-in in two stages.
- New labeled clips.
- A measurement of live partial transcripts.
- The selection of production values.
