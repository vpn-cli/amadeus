# Training script

`train.py` trains a LoRA adapter on the dataset of `finetune build`, and writes a GGUF file. The full procedure is in [docs/fine-tune.md](../../../docs/fine-tune.md).

**This script was not run.** The project has no GPU test for it. A test in `packages/evals/src/finetune/train-script.test.ts` reads it as text only.

## Versions

The parameter names agree with the documentation of these versions, read on 2026-12-29:

| Package | Version | Licence |
| --- | --- | --- |
| unsloth | 2026.12.17 | Apache-2.0 (the core package) |
| trl | 1.20.0 | Apache-2.0 |
| datasets | 4.7.0 to 5.2.0 | Apache-2.0 |

- Unsloth 2026.12.17 permits TRL up to 1.20.0. Do not install a newer TRL with it.
- Unsloth Studio has the licence AGPL-3.0. This folder uses no code of it.
- The base models `Qwen/Qwen3-4B-Instruct-2507` and `Qwen/Qwen3-1.7B` have the licence Apache-2.0.

## Profiles

| Profile | Model | GPU | Number format |
| --- | --- | --- | --- |
| `kaggle-4b` (default) | `Qwen/Qwen3-4B-Instruct-2507` | Kaggle T4, 16 GB | fp16, because a T4 has no bf16 |
| `laptop-1.7b` | `Qwen/Qwen3-1.7B` | 4 GB of video memory (estimate, not measured) | bf16 |

## Run

Use these commands in a Kaggle notebook with a T4 GPU and with internet access on. Replace the dataset name with your name.

```
!pip install -r /kaggle/input/amadeus-finetune/requirements.txt
!python /kaggle/input/amadeus-finetune/train.py --data /kaggle/input/amadeus-finetune --out /kaggle/working/amadeus-agent
```

The script writes the GGUF file to `/kaggle/working/amadeus-agent_gguf`.

## Checks in the script

- It stops if a row is longer than the token limit of the profile.
- It stops if the label mask of the first row has a system, user or tool message. Only assistant text must give a loss.
- It puts the chat template of the base model into the GGUF file. A different template can stop the structured tool calls.
