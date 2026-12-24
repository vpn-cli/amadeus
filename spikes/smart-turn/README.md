# Spike: Pipecat Smart Turn in ONNX

This standalone spike runs the open-source Smart Turn audio model on `onnxruntime-node`.
The model gives a probability that the speaker has finished the turn.
The spike is not a member of the root workspace, and `apps/server` does not use the model.

## Status

- The model facts below come from the model card, the file list of the model host and the reference code.
- The script `model` downloads the pinned model file with no API key and checks its SHA-256.
- The file goes to `spikes/smart-turn/out/`. That folder is in `.gitignore`, so the model file is not in git.
- The scores at the labeled pauses and turn ends are not done in this step. The result tables come in a later step.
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

The script `model` downloads the file only if the file in `spikes/smart-turn/out/` has a different SHA-256.
If the host refuses the download, the script writes `Download refused: HTTP <status>` and stops with exit code 1.
If the SHA-256 of the download is not the pinned value, the script writes `SHA-256 mismatch` and stops with exit code 1.
