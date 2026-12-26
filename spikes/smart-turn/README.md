# Spike: Pipecat Smart Turn in ONNX

This standalone spike runs the open-source Smart Turn audio model on `onnxruntime-node`.
The model gives a probability that the speaker has finished the turn.
The spike is not a member of the root workspace, and `apps/server` does not use the model.

## Status

- The model facts below come from the model card, the file list of the model host and the reference code.
- The script `model` downloads the pinned model file with no API key and checks its SHA-256.
- The file goes to `spikes/smart-turn/out/`. That folder is in `.gitignore`, so the model file is not in git.
- The script `start` gives the model score at each labeled pause and each turn end of the turn-taking set.
- The script `start` writes 4 scores files and `results.md` to `spikes/smart-turn/out/`.
- The option `--detector-scores` of the turn-taking eval command reads a scores file. It adds the detector to the policy sweep.
- The section Results has the run of 2026-12-24. The set is too small for a decision.
- This spike does not select a threshold, a wait or an audio window for production.

## Model facts

The tensor facts come from the output of `pnpm -C spikes/smart-turn model` with `onnxruntime-node` 1.31.1.
The batch dimension has the name `s6` in the model file. The spike uses a batch of 1.

| Fact | Value | Source |
| --- | --- | --- |
| Model | Smart Turn v3.2 (Whisper Tiny encoder and a linear classifier, 8M parameters) | Title of README.md of the code repo; model card |
| Model repo | `pipecat-ai/smart-turn-v3` on Hugging Face | https://huggingface.co/pipecat-ai/smart-turn-v3 |
| Revision | `f766f81d3cfdf7737ac64aad813d91bbfd56bf93` | https://huggingface.co/api/models/pipecat-ai/smart-turn-v3/revision/main |
| File | `smart-turn-v3.2-cpu.onnx` (int8 quantized, for CPU) | File list: https://huggingface.co/api/models/pipecat-ai/smart-turn-v3/tree/main |
| Source URL | https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx | Model host, public, no API key |
| Licence | BSD-2-Clause | Model card front matter `license: bsd-2-clause`; LICENSE of the code repo |
| File size | 8679182 bytes | Field `size` of the file list |
| SHA-256 | `2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f` | Field `lfs.oid` of the file list; `sha256sum` of the downloaded file |
| Input tensor | `input_features`, `float32`, `[batch, 80, 800]` (80 mel bins, 800 frames) | `pnpm -C spikes/smart-turn model`; inference.py |
| Output tensor | `logits`, `float32`, `[batch, 1]` | `pnpm -C spikes/smart-turn model` |
| Output meaning | Probability that the turn is complete. The comment in inference.py says: "ONNX model returns sigmoid probabilities". | inference.py |
| Rule of the reference code | Prediction 1 (complete) if the probability is more than 0.5. This is not a value of this repo. | inference.py |
| Session options of the reference code | Sequential execution, `inter_op_num_threads` 1, graph optimization `ORT_ENABLE_ALL`; Pipecat sets `intra_op_num_threads` to `cpu_count` (default 1) | inference.py; local_smart_turn_v3.py |
| Code repo | https://github.com/pipecat-ai/smart-turn at commit `4e12f2bbef04e47c348836f57100885f6973a5ae` | README.md, LICENSE, inference.py, audio_utils.py |
| Feature reference | https://github.com/pipecat-ai/pipecat at commit `a27f2ce499466d01602f8a41ee50e0db3270e1fc`, folder `src/pipecat/audio/turn/smart_turn/` | _whisper_features.py, local_smart_turn_v3.py, base_smart_turn.py |

## Audio preparation

The model reads 16 kHz mono PCM audio, with a maximum of 8 s.
The audio of a short input is at the end, and zeros fill the start.
Each step below comes from these files of the reference code:

- inference.py and audio_utils.py of the code repo at commit `4e12f2bbef04e47c348836f57100885f6973a5ae`.
- _whisper_features.py and base_smart_turn.py of Pipecat at commit `a27f2ce499466d01602f8a41ee50e0db3270e1fc`.

_whisper_features.py is a numpy copy of the Whisper feature extractor of Hugging Face Transformers.
inference.py calls that extractor as `WhisperFeatureExtractor(chunk_length=8)` with `do_normalize=True`.

1. Change each int16 sample to float32: divide it by 32768 (base_smart_turn.py).
2. Keep the last 128000 samples (8 s at 16 kHz). If the audio is shorter, put zeros at the start (audio_utils.py).
3. Subtract the mean of the 128000 samples. Then divide by sqrt(variance + 1e-7) (_whisper_features.py).
4. Apply a periodic Hann window of 400 samples with a hop of 160 samples and an FFT of 400. Add 200 samples of `reflect` pad on each side. Keep the power spectrum (_whisper_features.py).
5. Apply 80 mel filters from 0 Hz to 8000 Hz, with the Slaney mel scale and the Slaney normalization. Set a floor of 1e-10, then apply log10 (_whisper_features.py).
6. Remove the last frame, so that 800 frames stay (_whisper_features.py).
7. Clamp each value at the maximum value minus 8. Then calculate (x + 4) / 4 (_whisper_features.py).
8. Put the result in a float32 tensor of the shape [1, 80, 800] (inference.py).

## Licences

- Model file `smart-turn-v3.2-cpu.onnx`: BSD-2-Clause. The LICENSE of the code repo says `Copyright (c) 2024-2025, Daily`. The source has an en dash between the years.
- BSD-2-Clause permits use and redistribution, with or without changes, if the copy keeps the copyright notice. This spike does not redistribute the model file: it is not in git.
- Pipecat file _whisper_features.py: BSD-2-Clause. Its header says that parts come from Hugging Face Transformers, under Apache-2.0.
- `onnxruntime-node` 1.31.1: MIT (the `license` field of its package.json).

## Commands

Run each command from the repo root. No command needs an API key.

1. Install the dependencies of the spike: `pnpm -C spikes/smart-turn install`
2. Download the model and show its tensors: `pnpm -C spikes/smart-turn model`
3. Run the unit tests (a fake fetch function, no network, no model file): `pnpm -C spikes/smart-turn test`
4. Run the typecheck: `pnpm -C spikes/smart-turn typecheck`
5. Score the labeled pauses and the turn ends, and write the scores files and `results.md`: `pnpm -C spikes/smart-turn start`
6. Make the parity file of the audio preparation again: `pnpm -C spikes/smart-turn reference`

The script `reference` needs uv and network access. It gets 2 pinned files of the reference code and writes `reference/features-reference.json`.

The script `model` downloads the file only if the file in `spikes/smart-turn/out/` has a different SHA-256.
If the host refuses the download, the script writes `Download refused: HTTP <status>` and stops with exit code 1.
If the SHA-256 of the download is not the pinned value, the script writes `SHA-256 mismatch` and stops with exit code 1.

## Results

Do not use these results for a decision. The set is too small: it has 6 turn ends and 1 labeled pause.
This spike selects no production value.

The run was on 2026-12-24, on one Windows machine. Other programs ran on the machine at the same time.
These lines are a copy of the start of `results.md`:

- Model: `smart-turn-v3.2-cpu.onnx`. SHA-256: `2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f`.
- Windows: `pre0-tail0` (pre-roll 0 ms, tail 0 ms), `pre0-tail200` (pre-roll 0 ms, tail 200 ms), `pre100-tail0` (pre-roll 100 ms, tail 0 ms), `pre100-tail200` (pre-roll 100 ms, tail 200 ms).
- Turn ends: Warning: n = 6. Do not use these scores for a decision.
- Labeled pauses: Warning: n = 1. Do not use these scores for a decision.

The spike scores each point in 4 audio windows.
The audio of a window starts at the start of the turn minus the pre-roll. It stops at the point plus the tail.
The tail stops at the start of the next label and at the clip end.

### Scores

Each score is the probability that the turn is complete. The column At (ms) is the time of the hand label of the point.
The table is a copy of `results.md`.

| Clip | Point | At (ms) | pre0-tail0 | pre0-tail200 | pre100-tail0 | pre100-tail200 |
|---|---|---:|---:|---:|---:|---:|
| speech-normal | end of turn 1 | 3950 | 0.9823 | 0.9809 | 0.9730 | 0.9777 |
| speech-normal | end of turn 2 | 6629 | 0.9730 | 0.9809 | 0.9809 | 0.9777 |
| speech-normal | end of turn 3 | 9180 | 0.9605 | 0.9256 | 0.9619 | 0.9333 |
| speech-normal | end of turn 4 | 11147 | 0.9660 | 0.9589 | 0.9647 | 0.9794 |
| mid-pause | end of turn 1 | 2713 | 0.3298 | 0.7924 | 0.6614 | 0.8341 |
| mid-pause | pause 2 to 3 | 8586 | 0.0140 | 0.2209 | 0.0327 | 0.1028 |
| mid-pause | end of turn 2 | 10972 | 0.9505 | 0.8548 | 0.9228 | 0.9308 |

### Reference threshold 0.5

The reference code (inference.py) gives the prediction complete if the probability is more than 0.5.
This table uses 0.5 because it is the threshold of the reference code. It is not a production value.
The table is a copy of `results.md`.

| Window | Turn ends with a score above 0.5 | Labeled pauses with a score of 0.5 or less |
|---|---:|---:|
| pre0-tail0 | 5/6 | 1/1 |
| pre0-tail200 | 6/6 | 1/1 |
| pre100-tail0 | 6/6 | 1/1 |
| pre100-tail200 | 6/6 | 1/1 |

### Time

The session options are the options of the reference code: sequential execution, 1 inter-op thread and 1 intra-op thread.
The graph optimization level is `all`.
The inference time is the time of the model call only: the input tensor and `session.run`.
The audio preparation time is the time of the log-mel features of one window.
One warm-up call on silence comes first. Its time is not in the table.
The spike measured each of the 7 points 5 times in each of the 4 windows. Thus n = 140 for each stage.
Other programs ran on the machine, so the times change from run to run.
The table is a copy of `results.md`.

| Stage | Median (ms) | p90 (ms) | n |
|---|---:|---:|---:|
| Audio preparation | 98.6 | 153.2 | 140 |
| Inference | 86.2 | 114.5 | 140 |

### Policy sweep with the detector

The command `pnpm eval:turn-taking --detector-scores spikes/smart-turn/out/scores-pre0-tail0.json` adds the detector to the policy sweep.
It reads the scores of the window `pre0-tail0`. It does not run the model.
The detector score at the time t is the score of the last point of the turn at or before t + 100 ms.
The other values of the policy do not change: `endSilenceMs` is 550 ms, `completeThreshold` is 0.7 and `incompleteThreshold` is 0.3.
The terms of the columns are in the section Terms of the output and in `docs/turn-policy.md`.
These 2 lines are a copy of the output:

- Policy sweep: labeled pauses (pauses cut): Warning: n = 1. Do not use this rate for a decision.
- Policy sweep: turns (turns cut, wait): Warning: n = 6. Do not use this rate for a decision.

The table of the detector scores is a copy of the output, section `### Detector smart_turn at each labeled pause and each turn end`.

| Clip | Point | Score |
|---|---|---:|
| speech-normal | end of turn 1 | 0.982 |
| speech-normal | end of turn 2 | 0.973 |
| speech-normal | end of turn 3 | 0.960 |
| speech-normal | end of turn 4 | 0.966 |
| mid-pause | end of turn 1 | 0.330 |
| mid-pause | pause 2 to 3 | 0.014 |
| mid-pause | end of turn 2 | 0.950 |

The table of the policy sweep is a copy of the output, section `### Policy sweep`.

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
| smart_turn (scores file) | 256 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 296 | 679 | 6 | -320 | 0 |
| smart_turn (scores file) | 256 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 296 | 679 | 6 | -320 | 0 |
| smart_turn (scores file) | 256 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 296 | 679 | 6 | -320 | 0 |
| smart_turn (scores file) | 256 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 296 | 679 | 6 | -320 | 0 |
| smart_turn (scores file) | 384 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 424 | 679 | 6 | -192 | 0 |
| smart_turn (scores file) | 384 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 424 | 679 | 6 | -192 | 0 |
| smart_turn (scores file) | 384 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 424 | 679 | 6 | -192 | 0 |
| smart_turn (scores file) | 384 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 424 | 679 | 6 | -192 | 0 |
| smart_turn (scores file) | 448 | 768 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/6 (16.7%, 95% CI 3.0% to 56.4%) | 0 | 488 | 679 | 6 | -128 | 0 |
| smart_turn (scores file) | 448 | 1024 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 488 | 679 | 6 | -128 | 0 |
| smart_turn (scores file) | 448 | 1536 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 488 | 679 | 6 | -128 | 0 |
| smart_turn (scores file) | 448 | 2048 | 0/1 (0.0%, 95% CI 0.0% to 79.3%) | 0/6 (0.0%, 95% CI 0.0% to 39.0%) | 0 | 488 | 679 | 6 | -128 | 0 |

## Limits

- The set is too small for a decision: it has 6 turn ends and 1 labeled pause.
- One speaker recorded all clips with one laptop mic in one room.
- The labels are hand labels. Their error is approximately 100 ms.
- The score of one point changes with the window. At the point end of turn 1 of the clip mid-pause, the score is from 0.3298 to 0.8341.
- The audio of a point stops at the hand label or 200 ms after it. A detector in the runtime gets its audio at a later time.
- The sweep uses the score of the last point of the turn. It does not run the model at each window of silence.
- The spike measured only the int8 CPU file `smart-turn-v3.2-cpu.onnx`.
- The times come from one machine. Other programs ran on that machine at the same time.
- The parity file covers only the audio preparation. No Python run of the model was compared with the scores of this spike.
- The detector is not in the server runtime.

## New run after new clips

Run each command from the repo root.

1. Record and label the clips as `fixtures/audio/README.md` says. Add them to `packages/evals/turn-taking/clips.json`. Then run `pnpm -C spikes/smart-turn install`.
2. Download the model, or keep the file that has the pinned SHA-256: `pnpm -C spikes/smart-turn model`
3. If the audio preparation changed, run `pnpm -C spikes/smart-turn reference`. It makes the parity file again and needs uv and network access. Do not run it for new clips only.
4. Run the unit tests: `pnpm -C spikes/smart-turn test`
5. Score the points of the new set: `pnpm -C spikes/smart-turn start`
6. Add the scores to the policy sweep: `pnpm eval:turn-taking --detector-scores spikes/smart-turn/out/scores-pre0-tail0.json`
7. Copy the tables into this README from `spikes/smart-turn/out/results.md` and from the output of the eval command.

## Work that is not done

- A Smart Turn adapter behind the `TurnDetector` interface. The interface is on `main` (pull request #60, merge commit `3dd243d`).
- A detector in the runtime.
- The spike for Deepgram Flux.
- New labeled clips.
- A measurement of the fp32 file.
- The selection of production values.
