# Turn-taking report

This file is generated. Do not edit it by hand. To make it again, run `pnpm eval:turn-taking --write`.

- Model: `apps/server/src/assets/models/silero_vad.onnx` (Silero VAD v6.3). SHA-256 prefix: `f6f4407b41e05e27`.
- Window: 32 ms (512 samples at 16 kHz). Label tolerance: 100 ms on each side of a label or an event.
- Silence after each turn slice: 3008 ms (94 windows of probability 0).
- Server segmenter values that do not change: `onsetThreshold` 0.5, `minSpeechMs` 250, `pendingGapMs` 96, `maxSpeechMs` 30000.
- Client barge-in values that do not change: `negativeSpeechThreshold` 0.4, `redemptionMs` 256.
- Production values: server `endSilenceMs` 550 and `offsetThreshold` 0.35; client `positiveSpeechThreshold` 0.65 and `minSpeechMs` 96. The tables mark these rows with "(default)".

## Data

| Clip | Background | Duration (s) | Speech labels | Turns | Labeled pauses | Acks | Events |
|---|---|---:|---:|---:|---:|---:|---:|
| speech-normal | room | 13.30 | 4 | 4 | 0 | 0 | 0 |
| mid-pause | room | 12.06 | 3 | 2 | 1 | 0 | 0 |
| cough | cough | 16.94 | 0 | 0 | 0 | 0 | 0 |
| noise-only | noise | 19.56 | 0 | 0 | 0 | 0 | 0 |
| echo-speakers | echo | 21.04 | 0 | 0 | 0 | 0 | 0 |
| Total |  | 82.90 | 7 | 6 | 1 | 0 | 0 |

## Sample size

- Labeled pauses (pauses cut): Warning: n = 1. Do not use this rate for a decision.
- Turns (turns cut, wait, turns hit, onset delay): Warning: n = 6. Do not use this rate for a decision.
- Acks (acks with a trigger): n = 0. The tables show n/a.
- Events of the kind cough (events with a trigger): n = 0. The tables show n/a.
- Events of the kind throat (events with a trigger): n = 0. The tables show n/a.
- Events of the kind breath (events with a trigger): n = 0. The tables show n/a.
- Events of the kind laugh (events with a trigger): n = 0. The tables show n/a.
- Events of the kind echo (events with a trigger): n = 0. The tables show n/a.
- Events of the kind noise (events with a trigger): n = 0. The tables show n/a.
- Background time for the false triggers per minute: room 0.26 min, noise 0.33 min, cough 0.28 min, echo 0.35 min.

## Terms

- `S` is the start of a turn (the start of its first label). `E` is the end of a turn (the end of its last label).
- A decision is a `speech_end` of the server segmenter with the reason `silence` or `max_duration`, at its `decidedAtMs`.
- A false cutoff is a decision `d` with `S < d < E - 100`.
- A labeled pause is cut if a false cutoff has `e_i <= d <= s_(i+1) + 100`. The pause is the gap between label `i` and label `i+1` of one turn.
- An in-label cutoff is a false cutoff that no labeled pause contains.
- The wait is `d - E` for the first decision with `d >= E - 100`. A turn with no such decision is a missed end.
- A server false onset is a `speech_start` of a run on the full clip that touches no turn label. The span of the onset is `[startMs, confirmedAtMs]`.
- A trigger is an `onSpeechRealStart` of the client barge-in rule. The client stops the agent playback on it.
- A turn is hit if a trigger touches `[S - 100, E + 100]`. The onset delay is `triggerAtMs - S` of the first such trigger.
- Each trigger has one class, in this sequence: turn, ack, event, background. The span of a trigger is `[startMs, triggerAtMs]`. A span touches a label or an event if it overlaps it after the tolerance is added.
- False triggers per minute: the background triggers, divided by the minutes of clip time outside the speech labels and the events.
- A rate shows `k/n`, the percent and the Wilson 95% interval. For n = 0, the cell shows `n/a`.

## End of turn: server segmenter

### offsetThreshold 0.2

| endSilenceMs | Effective (ms) | Pauses cut | Turns cut | In-label cutoffs | Wait median (ms) | Wait p90 (ms) | Wait n | Median change (ms) | Missed ends | Server false onsets |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 256 | 256 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 312 | 391 | 6 | -304 | 0 | 2 |
| 320 | 320 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 376 | 455 | 6 | -240 | 0 | 2 |
| 384 | 384 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 440 | 519 | 6 | -176 | 0 | 2 |
| 448 | 448 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 504 | 583 | 6 | -112 | 0 | 2 |
| 550 | 576 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 632 | 711 | 6 | +16 | 0 | 2 |
| 640 | 640 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 696 | 775 | 6 | +80 | 0 | 2 |
| 768 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 824 | 903 | 6 | +208 | 0 | 2 |
| 896 | 896 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 952 | 1031 | 6 | +336 | 0 | 2 |
| 1024 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 1080 | 1159 | 6 | +464 | 0 | 2 |
| 1280 | 1280 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 1336 | 1415 | 6 | +720 | 0 | 2 |
| 1536 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 1592 | 1671 | 6 | +976 | 0 | 2 |
| 2048 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 2104 | 2183 | 6 | +1488 | 0 | 2 |

### offsetThreshold 0.35

| endSilenceMs | Effective (ms) | Pauses cut | Turns cut | In-label cutoffs | Wait median (ms) | Wait p90 (ms) | Wait n | Median change (ms) | Missed ends | Server false onsets |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 256 | 256 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 296 | 370 | 6 | -320 | 0 | 2 |
| 320 | 320 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 360 | 434 | 6 | -256 | 0 | 2 |
| 384 | 384 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 424 | 498 | 6 | -192 | 0 | 2 |
| 448 | 448 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 488 | 562 | 6 | -128 | 0 | 2 |
| 550 (default) | 576 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 616 | 690 | 6 | 0 | 0 | 2 |
| 640 | 640 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 680 | 754 | 6 | +64 | 0 | 2 |
| 768 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 808 | 882 | 6 | +192 | 0 | 2 |
| 896 | 896 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 936 | 1010 | 6 | +320 | 0 | 2 |
| 1024 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 1064 | 1138 | 6 | +448 | 0 | 2 |
| 1280 | 1280 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 1320 | 1394 | 6 | +704 | 0 | 2 |
| 1536 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 1576 | 1650 | 6 | +960 | 0 | 2 |
| 2048 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 2088 | 2162 | 6 | +1472 | 0 | 2 |

### offsetThreshold 0.5

| endSilenceMs | Effective (ms) | Pauses cut | Turns cut | In-label cutoffs | Wait median (ms) | Wait p90 (ms) | Wait n | Median change (ms) | Missed ends | Server false onsets |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 256 | 256 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 2/6 | 1 | 296 | 370 | 6 | -320 | 0 | 2 |
| 320 | 320 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 360 | 434 | 6 | -256 | 0 | 2 |
| 384 | 384 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 424 | 498 | 6 | -192 | 0 | 2 |
| 448 | 448 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 488 | 562 | 6 | -128 | 0 | 2 |
| 550 | 576 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 616 | 690 | 6 | 0 | 0 | 2 |
| 640 | 640 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 680 | 754 | 6 | +64 | 0 | 2 |
| 768 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 808 | 882 | 6 | +192 | 0 | 2 |
| 896 | 896 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 936 | 1010 | 6 | +320 | 0 | 2 |
| 1024 | 1024 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 | 0 | 1064 | 1138 | 6 | +448 | 0 | 2 |
| 1280 | 1280 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 1320 | 1394 | 6 | +704 | 0 | 2 |
| 1536 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 1576 | 1650 | 6 | +960 | 0 | 2 |
| 2048 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 | 0 | 2088 | 2162 | 6 | +1472 | 0 | 2 |

## Labeled pauses

| Clip | Labels | Gap (ms) | Cut at the default | Smallest endSilenceMs with no cut (offsetThreshold 0.35) |
|---|---|---:|---|---:|
| mid-pause | 2 to 3 | 1372 | yes | 1024 |

## End of turn: policy with the text rule

- The policy is `decideEndOfTurn` in `apps/server/src/vad/turn-policy.ts`. The detector is the text rule `scoreTurnText` in `apps/server/src/pipeline/turn-text-rule.ts`.
- The transcript at the time `t` is the text of the labels of the turn that end at or before `t + 100` ms. No STT runs.
- The silence starts after the last window with a probability of `offsetThreshold` or more. At each window of silence, the policy gets the silence and the score of the transcript.
- A score of `completeThreshold` or more gives the wait `completeSilenceMs`. A score of `incompleteThreshold` or less gives the wait `incompleteSilenceMs`. A different score gives the wait `endSilenceMs`.
- Values that do not change: `endSilenceMs` 550, `completeThreshold` 0.7, `incompleteThreshold` 0.3 and the server `offsetThreshold` 0.35.
- The row "none (fixed wait)" has no detector score. Thus it ends each turn after `endSilenceMs` of silence, as the server does.
- The terms of the section "Terms" apply. The median change is the wait median minus the wait median of the row "none (fixed wait)".
- Policy sweep: labeled pauses (pauses cut): Warning: n = 1. Do not use this rate for a decision.
- Policy sweep: turns (turns cut, wait): Warning: n = 6. Do not use this rate for a decision.
- This sweep selects no production value.

### Text rule at each labeled pause and each turn end

| Clip | Point | Transcript | Rule | Score |
|---|---|---|---|---:|
| speech-normal | end of turn 1 | What's the status of order 1042? | terminal_punctuation | 1 |
| speech-normal | end of turn 2 | What time is it right now? | terminal_punctuation | 1 |
| speech-normal | end of turn 3 | Can you check my order again? | terminal_punctuation | 1 |
| speech-normal | end of turn 4 | Thanks, that's all. | terminal_punctuation | 1 |
| mid-pause | end of turn 1 | I want to check my order | no_rule | 0.5 |
| mid-pause | pause 2 to 3 | My order number is | dangling_word | 0 |
| mid-pause | end of turn 2 | My order number is 1042 | no_rule | 0.5 |

### Policy sweep

| Detector | completeSilenceMs | incompleteSilenceMs | Pauses cut | Turns cut | In-label cutoffs | Wait median (ms) | Wait p90 (ms) | Wait n | Median change (ms) | Missed ends |
|---|---:|---:|---|---|---:|---:|---:|---:|---:|---:|
| none (fixed wait) | 550 | 550 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 616 | 690 | 6 | 0 | 0 |
| text rule | 256 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 342.5 | 679 | 6 | -273.5 | 0 |
| text rule | 256 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 342.5 | 679 | 6 | -273.5 | 0 |
| text rule | 256 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 342.5 | 679 | 6 | -273.5 | 0 |
| text rule | 256 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 342.5 | 679 | 6 | -273.5 | 0 |
| text rule | 384 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 470.5 | 679 | 6 | -145.5 | 0 |
| text rule | 384 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 470.5 | 679 | 6 | -145.5 | 0 |
| text rule | 384 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 470.5 | 679 | 6 | -145.5 | 0 |
| text rule | 384 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 470.5 | 679 | 6 | -145.5 | 0 |
| text rule | 448 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 534.5 | 679 | 6 | -81.5 | 0 |
| text rule | 448 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 534.5 | 679 | 6 | -81.5 | 0 |
| text rule | 448 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 534.5 | 679 | 6 | -81.5 | 0 |
| text rule | 448 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 534.5 | 679 | 6 | -81.5 | 0 |

## Barge-in: client rule

| Positive threshold | minSpeechMs | Turns hit | Onset delay median (ms) | Onset delay p90 (ms) | Acks with a trigger | Events: cough | Events: throat | Events: breath | Events: laugh | Events: echo | Events: noise | False triggers per min: room | False triggers per min: noise | False triggers per min: cough | False triggers per min: echo |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0.5 | 96 | 6/6 | 105.5 | 131 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 6.13 | 14.17 | 5.70 |
| 0.5 | 160 | 6/6 | 169.5 | 195 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 3.07 | 7.08 | 5.70 |
| 0.5 | 256 | 6/6 | 265.5 | 291 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 3.07 | 0.00 | 2.85 |
| 0.5 | 384 | 6/6 | 393.5 | 419 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 0.00 | 0.00 | 2.85 |
| 0.65 | 96 (default) | 6/6 | 105.5 | 131 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 6.13 | 10.63 | 5.70 |
| 0.65 | 160 | 6/6 | 169.5 | 195 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 0.00 | 3.54 | 5.70 |
| 0.65 | 256 | 6/6 | 265.5 | 291 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 0.00 | 0.00 | 2.85 |
| 0.65 | 384 | 6/6 | 393.5 | 419 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 0.00 | 0.00 | 2.85 |
| 0.8 | 96 | 6/6 | 105.5 | 131 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 0.00 | 3.54 | 2.85 |
| 0.8 | 160 | 6/6 | 169.5 | 195 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 0.00 | 0.00 | 2.85 |
| 0.8 | 256 | 6/6 | 265.5 | 291 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 0.00 | 0.00 | 2.85 |
| 0.8 | 384 | 6/6 | 393.5 | 419 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | 0.00 | 0.00 | 2.85 |

## Limits

- A person put the labels in Audacity by hand. A label can be wrong by approximately 100 ms.
- The client runs Silero v5 in the browser on its own resampled stream. This report uses the server Silero v6.3 probabilities of the 16 kHz WAV files. Thus the barge-in numbers are approximate.
- The score adds 3008 ms of probability 0 after each turn slice. This is perfect silence. Room noise above the offset threshold can make a real wait longer.
- The wait starts at the hand label end, not at the last voiced window. It is not equal to `vad_end_ms` of the production metrics.
- All clips come from one laptop mic in one room.
- The policy sweep uses the label text as the transcript. A live STT gives a partial transcript later, and its words and punctuation can be different.
- A person typed the punctuation of the labels, and the text rule reads it.
- The policy is not in the server runtime. The server uses the fixed wait.
