# End-of-turn policy and text-rule baseline

This doc describes the end-of-turn policy, the text rule and the eval that measures them. It is part 1 of roadmap Phase 3 (`docs/ROADMAP.md`, section 7).

## Status

- The policy is `decideEndOfTurn` in `apps/server/src/vad/turn-policy.ts`. It is a pure function.
- The text rule is `scoreTurnText` in `apps/server/src/pipeline/turn-text-rule.ts`. It is a pure function and the baseline detector.
- The eval is `sweepTurnPolicy` in `packages/evals/src/turn-taking/policy-sweep.ts`.
- The `TurnDetector` interfaces are in `apps/server/src/adapters/types.ts`. Vipin approved them on 2026-12-24 (contract proposal 2). They are on `main` from pull request #60 (merge commit 3dd243d).
- The text-rule detector and the fake detector implement the interfaces. See the section `Turn detectors`.
- With `TURN_DETECTOR=text-rule` and the Silero VAD, the runtime applies the policy with the text-rule detector. See the section `Policy in the runtime`.
- The config value `TURN_DETECTOR` selects the detector. The default is `off`.
- With the default, the server uses the fixed wait: `endSilenceMs` 550 of `DEFAULT_SEGMENTER_CONFIG` in `apps/server/src/vad/segmenter.ts`.
- With the default, `SileroVadSegmenter` in `apps/server/src/adapters/vad/silero.ts` drives the segmenter with this fixed wait.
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

The interfaces are `TurnDetectorAdapter`, `TurnDetectorSession`, `TurnDetectorInput` and `TurnDetectorCapabilities` in `apps/server/src/adapters/types.ts`. Three detectors implement them. If `TURN_DETECTOR` is `text-rule`, the runtime uses the text-rule detector. If `TURN_DETECTOR` is `smart-turn`, the runtime uses the Smart Turn detector. The fake detector is only for tests.

| Detector | File | `capabilities.audio` | Score |
|---|---|---|---|
| `text-rule` | `apps/server/src/adapters/turn-detector/text-rule.ts` | false | The score of `scoreTurnText` for the `transcript` of the input. |
| `smart-turn` | `apps/server/src/adapters/turn-detector/smart-turn.ts` | true | The probability of the Smart Turn v3.2 model that the turn is complete, for the audio of the turn. |
| `fake-turn-detector` | `apps/server/src/adapters/fakes/fake-turn-detector.ts` | The option `audio`. The default is false. | The next step of the script `scores`. |

Rules of the text-rule detector:

- It does not read `silenceMs` or `turnId`. The same transcript always gives the same score.
- It has no `push` method, because it reads no audio.
- It uses no model and no network. It imports only the text rule, the contract and the error functions. A test examines the imports.

Rules of the Smart Turn detector (`smart-turn`):

- It reads only the audio of the turn. It does not read `transcript` or `silenceMs`.
- `startTurn` clears the samples of the session. `push` copies the samples of each frame into a ring of the last 8 s (128000 samples).
- `push` does no feature work and no inference.
- The audio preparation and the inference run in 1 worker thread of the process. The worker starts at the first `open`, and the calls share it.
- An absent model file, a wrong size or SHA-256, other tensor names, an inference error and an exit of the worker give `turn_detector_error`.
- [smart-turn-adapter.md](smart-turn-adapter.md) gives the config, the download, the worker, the fallbacks and the measured numbers.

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

This command also runs the tests of the Smart Turn detector. The tests that need the real model file skip if the file is absent.

## Policy in the runtime

This section describes part 3 of roadmap Phase 3: the end-of-turn policy in the runtime. No production value is selected.

### Config

The server reads 7 variables at the start. Only `apps/server/src/adapters/factory.ts` reads them. `loadTurnDetectorConfig` reads 6 variables, and `loadSmartTurnModelPath` reads `SMART_TURN_MODEL_PATH`. `.env.example` lists each variable with no value.

| Variable | Permitted values | Default |
|---|---|---|
| `TURN_DETECTOR` | `off`, `text-rule` or `smart-turn` | `off` |
| `TURN_COMPLETE_SILENCE_MS` | An integer in ms from 0 to 550, with digits only. It is the wait after a complete score. | 550 |
| `TURN_INCOMPLETE_SILENCE_MS` | An integer in ms of 550 or more, with digits only. It is the wait after an incomplete score. | 550 |
| `TURN_COMPLETE_THRESHOLD` | A decimal number from 0 to 1. It must be more than `TURN_INCOMPLETE_THRESHOLD`. | 0.7 |
| `TURN_INCOMPLETE_THRESHOLD` | A decimal number from 0 to 1. It must be less than `TURN_COMPLETE_THRESHOLD`. | 0.3 |
| `TURN_DETECTOR_TIMEOUT_MS` | An integer in ms from 1 to 10000. It is the time limit of one score call. | 300 |
| `SMART_TURN_MODEL_PATH` | The path of the Smart Turn model file. A relative path resolves from the repo root. The server reads it only for `smart-turn` with the Silero VAD. | `apps/server/models/smart-turn/smart-turn-v3.2-cpu.onnx` |

Rules of the config:

- No value, an empty value or spaces only give the default.
- No variable changes `endSilenceMs`. It stays 550.
- The default of each wait is 550 ms, the value in `DEFAULT_TURN_POLICY_CONFIG`. Thus with the defaults, each score gives the fixed wait.
- A wrong value or an invalid policy stops the server start. The error names the variable, or it starts with `Invalid turn policy config:`.
- The server examines each variable also when `TURN_DETECTOR` is `off`.
- The default time limit of 300 ms is only a safe default.
- No production value is selected. The selection is decision eot-3, and only Vipin can make it.
- The tests are in `apps/server/src/adapters/turn-detector/config.test.ts` and `apps/server/src/adapters/factory.turn-detector.test.ts`.
- An absent or bad model file at `SMART_TURN_MODEL_PATH` does not stop the server start. The section Fallbacks gives the result for `smart-turn`.
- The tests of `smart-turn` in the factory are in `apps/server/src/adapters/factory.smart-turn.test.ts` and `apps/server/src/adapters/factory.smart-turn-path.test.ts`.

### Default

- The default of `TURN_DETECTOR` is `off`.
- With `off`, the runtime opens no detector session and makes no score call.
- The VAD path is the path of today: `SileroVadSegmenter` with the fixed wait of 550 ms.
- `apps/server/src/adapters/factory.turn-detector.test.ts` shows that the adapters of the call then have no `turnDetection`.
- `apps/server/src/agent/handler.turn-detector.test.ts` shows that a call with no `turnDetection` opens no detector session.

### Design

The policy needs the silence time at each VAD window. The contract gives no silence time before the `speech_end` event. But `VadSession.probability` gives the probability of each window. Thus a segmenter outside the vendor file can apply the policy at each window.

1. `PolicyVadSegmenter` (`apps/server/src/vad/policy-segmenter.ts`) is the VAD segmenter of a call with a detector.
2. It gets the probability of each window of 512 samples (32 ms) from `VadSession.probability`.
3. It gives each probability to the pure segmenter `VadHysteresisSegmenter` in `apps/server/src/vad/segmenter.ts`.
4. The segmenter has a new optional input, the function `SilenceEndDecider`. The segmenter calls it at each silent window of a user turn.
5. In `PolicyVadSegmenter`, this function calls `decideEndOfTurn(silenceMs, score, config)`.
6. `silenceMs` is the time from the end of the last voiced window to the end of this window.
7. The score is the newest score of the detector for the turn, or null.

With no `SilenceEndDecider`, the segmenter gives the events of today. `apps/server/src/vad/segmenter.property.test.ts` shows this.

`TurnDetectorController` (`apps/server/src/runtime/turn-detector-controller.ts`) uses the detector session of the call:

- The runtime calls `open()` at the start of a call and `close()` at the end of the call.
- The controller calls `startTurn` at the start of a user turn. It does not call it again when the user speaks after a pause in a turn that started in `LISTENING`.
- It calls `push` for each mic frame of the turn only if `capabilities.audio` is true. The text-rule detector has `capabilities.audio` false.
- At a silent window, it starts a score call only if no score call is open. Thus a turn has a maximum of 1 open score call.
- Each score call gets the turn ID, the newest partial transcript and the silence time. The transcript is the finals of the turn, then the newest partial.
- Each score call gets an `AbortSignal`. The signal aborts at the time limit, at a voiced window, at the end or abort of the turn and at the call end.
- The frame path never waits for a score call. The segmenter reads the newest stored score, and the result of a call comes later.

The turn stays open in the wait. If the user speaks again in the wait, the segmenter gets a voiced window, and the same turn continues. The turn keeps its turn ID, and the server stores 1 user transcript for it. `apps/server/src/runtime/turn-detection.test.ts` shows this.

The design has no shorter wait in the segmenter with a timer in the runtime. That design can end a turn while the user speaks again at the end of the wait.

Metrics and trace:

- The detector is a new pipeline stage. `TurnTimer.recordTurnDetectorScore` in `apps/server/src/metrics/turn-timer.ts` records the mark of each score call with a result.
- The trace has the span `turn_detector` with the duration, the score and the number of score calls (`apps/server/src/metrics/turn-spans.ts`).
- `vad_end_ms` of a turn is the silence time at the end decision.
- The `turn_metrics` event has no new field.

### Fallbacks

- These 4 failures give 1 stored error: a failed `open`, a rejected score, a score call that throws and an invalid score.
- The stored error has the stage `vad` and the code `turn_detector_error`.
- The server also writes 1 warn log line `turn_detector_error`.
- After this error, the call continues with the fixed wait and no detector. The controller makes no more detector calls.
- The caller gets no error event.
- The time limit `TURN_DETECTOR_TIMEOUT_MS` aborts the open score call. A voiced window also aborts it. Then the policy uses no score, and the abort is not an error.
- A null score gives the fixed wait of 550 ms.
- If the VAD is not Silero, the server writes the warn line `turn_detector_needs_silero`. Then no detector is on, and the end of turn is the fixed wait.
- With `smart-turn`, an absent model file, a wrong size or a wrong SHA-256 fails the `open` of each call.
- With `smart-turn`, other tensor names, an inference error and an exit of the worker also give `turn_detector_error`.
- With `smart-turn` and no model file, the server starts. It writes 1 warn line `smart_turn_model_missing` with the path and the download command.
- Below the restart limit, an exit of the Smart Turn worker during a run rejects only the running request. A new worker starts at once for the queued requests.
- The restart limit is 3 restarts in 60 s. If the worker stops at this limit, the queued requests and later calls give `turn_detector_error`.
- With `smart-turn`, `open` has a time limit of 5000 ms. At the limit, the call gets `turn_detector_error` and uses the fixed wait.

The tests of the fallbacks:

- `apps/server/src/runtime/turn-detection.test.ts`: a failed open, a rejected score, a score call that throws, a slow detector and a null score.
- `apps/server/src/runtime/turn-detector-controller.test.ts`: an invalid score, the time limit and the abort by a voiced window.
- `apps/server/src/adapters/factory.turn-detector.test.ts`: a VAD that is not Silero.
- `apps/server/src/runtime/smart-turn.int.test.ts`: `smart-turn` with a worker that stops, and with no model file.
- `apps/server/src/adapters/factory.smart-turn.test.ts` and `apps/server/src/app.smart-turn.test.ts`: the warn line `smart_turn_model_missing` for `smart-turn`.

### Limits in the runtime

- The silence time counts in steps of 32 ms, the length of 1 VAD window. Thus a wait ends at the first step that is equal to or more than the wait.
- A wait of 550 ms ends at a silence of 576 ms. `apps/server/src/vad/policy-segmenter.test.ts` asserts 576 ms.
- In `apps/server/src/runtime/turn-detection.test.ts`, the assertion for the wait of 550 ms accepts 576 ms to less than 620 ms.
- A complete score with a wait of 256 ms ends at 256 ms in `apps/server/src/vad/policy-segmenter.test.ts`. In `apps/server/src/runtime/turn-detection.test.ts`, the assertion accepts 256 ms to less than 300 ms.
- The first score call of a turn starts at the silent window of 32 ms (`apps/server/src/runtime/turn-detection.test.ts`).
- The segmenter reads the score before it gives the window to the controller. Thus a score applies from the window after its call (`apps/server/src/vad/policy-segmenter.test.ts`).
- Thus the earliest end with a score is at a silence of 64 ms.
- The text rule needs partial transcripts. An empty transcript gives no score, and then the policy uses the fixed wait.
- No live call with the detector was done. No measurement of live partial transcripts was done.
- The session config and the `turn_metrics` event do not name the detector. The log line `turn_detector_on` and the trace span `turn_detector` show it.

Two human steps are open:

1. Select the production values of the policy and of the time limit (decision eot-3) for `text-rule` and `smart-turn`. The decision needs about 30 labeled turns. Only Vipin can make this decision.
2. Do a live call with `TURN_DETECTOR=text-rule` and a live call with `TURN_DETECTOR=smart-turn`, with real keys. Only Vipin can do these calls.

### Check

1. Set `TURN_DETECTOR` to `text-rule` or `smart-turn` in the environment of the server.
2. Use the Silero VAD. It is the default with `VOICE_ADAPTERS=real` and with `VOICE_ADAPTERS=demo`.
3. Start the server.
4. Find the info log line `turn_detector_on` in the log of the server start.

The line `turn_detector_on` has the detector name and the policy values: `detector`, `end_silence_ms`, `complete_silence_ms`, `incomplete_silence_ms`, `complete_threshold`, `incomplete_threshold` and `score_timeout_ms`.

With `smart-turn`, the line `turn_detector_on` also has the field `model_path`. Before the server start, download the model file with `pnpm -C apps/server model:smart-turn`.

The tests of the policy in the runtime use fake adapters and need no API key. Run this command from the repo root:

- `pnpm -C apps/server exec vitest run src/runtime/turn-detection.test.ts src/adapters/factory.turn-detector.test.ts`
- `pnpm -C apps/server exec vitest run src/runtime/smart-turn.int.test.ts src/adapters/factory.smart-turn.test.ts` (the tests of `smart-turn`)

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

The change is in `apps/server/src/adapters/types.ts`. That file is a human-owned contract. Roadmap section 11 lists this change for Phase 3. The change is on `main` from pull request #60 (merge commit 3dd243d).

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
- The runtime gives the result of `score` to `decideEndOfTurn`. The fixed wait stays as the fallback. See the section `Policy in the runtime`.

## Work that is not done

- A live call with the text-rule detector and real keys. It is a human step.
- An adapter for Pipecat Smart Turn behind the interface.
- The spike for Deepgram Flux.
- Barge-in in two stages.
- New labeled clips.
- A measurement of live partial transcripts.
- The selection of production values.
