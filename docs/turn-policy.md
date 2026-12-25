# End-of-turn policy and text-rule baseline

This doc describes the end-of-turn policy, the text rule and the eval that measures them. It is part 1 of roadmap Phase 3 (`docs/ROADMAP.md`, section 7).

## Status

- The policy is `decideEndOfTurn` in `apps/server/src/vad/turn-policy.ts`. It is a pure function.
- The text rule is `scoreTurnText` in `apps/server/src/pipeline/turn-text-rule.ts`. It is a pure function and the baseline detector.
- The eval is `sweepTurnPolicy` in `packages/evals/src/turn-taking/policy-sweep.ts`.
- The `TurnDetector` interfaces are in `apps/server/src/adapters/types.ts`. Vipin approved them on 2026-12-24 (contract proposal 2).
- The text-rule detector and the fake detector implement the interfaces. See the section `Turn detectors`.
- No module of `apps/server/src/runtime` or `apps/server/src/session` calls the policy, the text rule or a detector. Thus the runtime does not use the 2 detectors.
- No config value selects a detector.
- The server uses the fixed wait: `endSilenceMs` 550 of `DEFAULT_SEGMENTER_CONFIG` in `apps/server/src/vad/segmenter.ts`.
- `SileroVadSegmenter` in `apps/server/src/adapters/vad/silero.ts` drives the segmenter with this fixed wait.
- No production value is selected.
- The eval set has 6 turns and 1 labeled pause. This set is too small for a decision.
- The spike `spikes/smart-turn` gives the scores of Pipecat Smart Turn for the eval. Its results are in `spikes/smart-turn/README.md`.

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

## Detector scores file

The turn-taking command can add an external end-of-turn detector to the policy sweep. The detector scores come from a JSON file. The command does not run a detector. It reads only the JSON file.

The option has 2 forms:

- `--detector-scores spikes/smart-turn/out/scores-pre0-tail0.json`
- `--detector-scores=spikes/smart-turn/out/scores-pre0-tail0.json`

A relative path starts at the repo root, not at the current folder. An absolute path stays as it is.

The program `spikes/smart-turn` makes such a file. Run `pnpm -C spikes/smart-turn start` first. Then run `pnpm eval:turn-taking --detector-scores spikes/smart-turn/out/scores-pre0-tail0.json`.

The file format (`packages/evals/src/turn-taking/detector-scores.ts`):

```json
{
  "version": 1,
  "detector": "smart_turn",
  "points": [
    { "clipId": "talk", "turn": 1, "kind": "pause", "atMs": 2016, "score": 0.1 },
    { "clipId": "talk", "turn": 1, "kind": "turn_end", "atMs": 3808, "score": null }
  ]
}
```

The rules of the file:

- `"version"` must be 1.
- `"detector"` is the name of the detector in the report. It must match `^[a-z][a-z0-9_]{0,39}$`.
- The names `none` and `text_rule` are reserved, because the rows of the fixed wait and of the text rule use them.
- `"kind"` is `pause` or `turn_end`. For a pause, `"atMs"` is the start of the labeled pause. For a turn end, `"atMs"` is the end of the turn.
- `"score"` is the probability, from 0 to 1, that the turn is complete. The value `null` means no score.
- Each labeled pause and each turn end of the set needs exactly one point with the same `clipId`, `turn`, `kind` and `atMs`.
- A point that is not a point of the set is a problem. A point that is in the file two times is also a problem.
- The command ignores other keys of the file.

The detector score at the time `t` is the score of the last point of the turn at or before `t + 100` ms. Before the first point of a turn, there is no score. With no score, the policy uses the fixed wait `endSilenceMs`.

The report gets these changes:

- The section `End of turn: policy with the text rule` gets 2 lines about the detector and the file.
- A new table gives the file score at each labeled pause and each turn end.
- The policy sweep gets 12 rows of the detector after the 12 rows of the text rule. The Detector cell is the name with `(scores file)`.

If the file cannot be read, is not valid or does not match the set, the command gives exit code 3. It prints each problem with the path of the file and writes no report.

The option does not work with `--write`, because the committed report has no detector rows. The command then gives exit code 2. Thus `docs/turn-taking-report.md` does not need a model file.

The tests of the option:

- `pnpm -C packages/evals exec vitest run src/turn-taking/detector-scores.test.ts src/turn-taking/command.test.ts`

## Turn detectors

The interfaces are `TurnDetectorAdapter`, `TurnDetectorSession`, `TurnDetectorInput` and `TurnDetectorCapabilities` in `apps/server/src/adapters/types.ts`. Two detectors implement them. No runtime module calls them.

| Detector | File | `capabilities.audio` | Score |
|---|---|---|---|
| `text-rule` | `apps/server/src/adapters/turn-detector/text-rule.ts` | false | The score of `scoreTurnText` for the `transcript` of the input. |
| `fake-turn-detector` | `apps/server/src/adapters/fakes/fake-turn-detector.ts` | The option `audio`. The default is false. | The next step of the script `scores`. |

Rules of the text-rule detector:

- It does not read `silenceMs` or `turnId`. The same transcript always gives the same score.
- It has no `push` method, because it reads no audio.
- It uses no model and no network. It imports only the text rule, the contract and the error functions. A test examines the imports.

Rules of the fake detector:

- A step of the script is a number, `null`, or an object with the fields `score`, `delayMs` and `error`.
- Each `score` call takes the next step. After the last step, each call gives `null`.
- A step with `delayMs` waits on the `AdapterScheduler` of the option `scheduler`.
- A step with `error` fails the call with that message.
- The fake records each `startTurn`, `push`, `score` and `close` call in `startedTurnIds`, `pushedFrames`, `scoreInputs` and `closeCount`.
- The option `openErrors` gives the result of each `open` call.

Errors of the 2 detectors (`apps/server/src/adapters/turn-detector/errors.ts`):

- A detector failure is an `AdapterError` with the stage `vad` and the code `turn_detector_error`. Examples are a `score` call after `close`, a scripted error and an error in the text rule.
- If the signal aborts, the `score` call stops immediately. It fails with an `AdapterError` with the stage `vad` and the code `aborted`. An abort is not a detector failure.

The tests of the detectors:

- `pnpm -C apps/server exec vitest run src/adapters/turn-detector src/adapters/fakes`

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

Decision: Vipin approved this change on 2026-12-24, as written (contract proposal 2 in `docs/contract-proposals.md`). `open()` and `close()` get no `AbortSignal` parameter.

The change is in `apps/server/src/adapters/types.ts`. That file is a human-owned contract. Roadmap section 11 lists this change for Phase 3. The merge of the change into `main` waits for Vipin (`.agents/rules/git.md`, rule 4).

The approved change:

```ts
// Approved on 2026-12-24 (contract proposal 2). It is in apps/server/src/adapters/types.ts.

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

Rules of the change:

- The change adds no value to `AdapterStage`. It does not touch `packages/protocol`.
- A detector error has the stage "vad" and the code "turn_detector_error". The runtime then uses the fixed wait.
- Each `score` call takes the AbortSignal of the turn. The call stops promptly when the turn aborts.
- A detector in the runtime is a new pipeline stage. It records a mark in `apps/server/src/metrics/turn-timer.ts`.
- Vendor code stays in `apps/server/src/adapters/<kind>/<vendor>.ts`. Code outside the adapters will import only the interface.
- In a later task, the runtime will give the result of `score` to `decideEndOfTurn`. The fixed wait stays as the fallback.

## Work that is not done

- The merge of the `TurnDetector` interfaces into `main`. It waits for Vipin (`.agents/rules/git.md`, rule 4).
- The policy and a detector in the runtime.
- A config value that selects a detector.
- An adapter for Pipecat Smart Turn behind the interface.
- The spike for Deepgram Flux.
- Barge-in in two stages.
- New labeled clips.
- A measurement of live partial transcripts.
- The selection of production values.
