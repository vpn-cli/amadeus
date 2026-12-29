# Fine-tune a small agent model

This document gives the procedure to train a small open-weight model on dialogs of a larger model. The tools are in `packages/evals/src/finetune`. The state on 2026-12-29: the tools are done, and no data run and no training run was made.

The method is context distillation. The teacher model gets the full `voice-v4` prompt. The student model learns from the same dialogs with a short prompt. A short prompt has fewer tokens, so the first token of a cold request can come earlier.

| System prompt | Size | Source |
| --- | --- | --- |
| `voice-v4` with help search and action tool (teacher) | 1614 characters | `apps/server/src/pipeline/prompt.ts` |
| `student-v1` (student) | 652 characters | `packages/evals/src/finetune/student-prompt.ts` |

The limit of the student prompt is 800 characters, which is about 200 tokens (estimate). The sizes do not include the tool schemas. The student gets the same tool schemas as the teacher.

## Rules for the data

1. Never train on real caller transcripts. The voice and the words of a caller are personal data. A model can keep parts of its training data, and it is not possible to remove one caller from a trained model.
2. Never train on a dialog that a person or a coding agent wrote for a test. Such a record has the source `fixture`. The terms of coding assistants limit the use of their output to train models.
3. Do not put a record or a dataset into git. The folder `packages/evals/finetune/data` is in `.gitignore`.
4. Use only a teacher and a caller of the next table. `finetune generate` and `finetune build` refuse all other models.

### Teachers

The licences and the terms are from research of December 2026. This table is not legal advice. Read the terms again before a data run.

| Model | Provider | Licence of the model | Rule |
| --- | --- | --- | --- |
| `openai/gpt-oss-120b` | Groq | Apache-2.0 | Permitted. This is the default teacher. |
| `openai/gpt-oss-20b` | Groq | Apache-2.0 | Permitted |
| `qwen/qwen3.8-27b` | Groq | Apache-2.0 | Permitted |
| `@cf/openai/gpt-oss-20b` | Cloudflare Workers AI | Apache-2.0 | Permitted |
| A model on the local server | Local | Apache-2.0 or MIT | Permitted if the record gives this licence |
| Gemini models | Google | Not applicable | Refused. The [Gemini API terms](https://aistudio.google.com/docs/terms) forbid the development of competing models. |
| Llama models | All | Llama Community License | Refused. A shared model that was trained on Llama output must have a name that starts with "Llama". |
| Gemma 1 to 3n | All | Gemma Terms | Refused. A model that was trained on Gemma output is a "Model Derivative". |
| Mistral research models | All | Mistral Research License | Refused. The output is for research only. |

The [Groq Services Agreement](https://console.groq.com/docs/legal/services-agreement) forbids the use of its service to make an offering that competes with it. An agent model for a shop is not such an offering, in the view of this project.

### Licence of each part

| Part | Licence |
| --- | --- |
| Personas, prompts, tool schemas, tool results | MIT (this project) |
| Replies and tool calls of the agent | The licence of the teacher model |
| User texts | The licence of the caller model |
| Base models `Qwen/Qwen3-4B-Instruct-2507` and `Qwen/Qwen3-1.7B` | Apache-2.0 |
| Unsloth core, TRL and `datasets` | Apache-2.0 |
| Unsloth Studio | AGPL-3.0. This project uses no code of it. |

## Training personas

The 44 training personas are in `packages/evals/finetune/personas`. Each folder is one behavior. No training persona has the ID, the title or the goal of an eval persona, and a test makes sure of this.

| Behavior | Personas |
| --- | --- |
| `order-status` | 5 |
| `missing-order-id` | 4 |
| `unknown-order` | 4 |
| `help-search` | 6 |
| `cancel-confirmed` | 9 |
| `cancel-refused` | 7 |
| `no-tool` | 5 |
| `goodbye` | 4 |

## Procedure

Run each command from the repo root. Steps 1, 5 and 6 need a person: they use a provider key, a Kaggle account or a GPU. All providers of this procedure have a free tier.

### 1. Generate the dialogs

A caller model plays the persona, and the teacher model plays the agent. The session uses the real session runtime and the real tools with the seeded orders of the persona. The default caller is the local model.

1. Print the plan. This command sends no request.

```
pnpm -C packages/evals finetune generate --samples=8
```

2. Start the local server for the caller. The flags are in [llm-failover.md](llm-failover.md), section 8.
3. Set `LOCAL_LLM_BASE_URL` to `http://127.0.0.1:8081/v1` in the shell. Set the teacher key in `GROQ_API_KEY_2`. The command does not read `.env`.
4. Start the data run.

```
pnpm -C packages/evals finetune generate --samples=8 --live
```

- The run waits 6500 ms between the starts of 2 requests to a hosted provider. The option `--interval-ms` changes this value.
- Each complete dialog gives one file below `packages/evals/finetune/data/records`. A dialog that is not complete gives no file.
- At a daily limit of the provider, the run stops with exit code 3 and prints the command to continue. The next run skips the dialogs that have a file.
- The file `incomplete.txt` in the record folder lists the dialogs that were not complete. The next run tries them last.
- After 3 dialogs in sequence that are not complete, the run stops.
- For Cloudflare, use the options `--teacher-provider=cloudflare` and `--teacher-model=@cf/openai/gpt-oss-20b`. Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in the shell.

With 8 samples for each persona, the plan has 352 dialogs. Its request maximum is 2800 teacher requests and 1400 caller requests, with 1 tool call in each turn. A daily limit of 300 teacher requests then gives a maximum of 10 days (estimate).

### 2. Build the dataset

```
pnpm -C packages/evals finetune build
```

The command writes `train.jsonl`, `validation.jsonl` and `dataset-card.md` to `packages/evals/finetune/data/dataset`. It prints one line for each dialog that it drops. It drops a dialog if one of these conditions is true:

- The source is `fixture`, the source fields are absent, or a model is not permitted.
- The record is not valid, or no training persona agrees with it.
- A user text of 4 or more words is equal to a user text of an eval scenario. The comparison ignores case and punctuation. It also drops a dialog whose user texts together are equal to those of a scenario.
- The call grader `packages/evals/src/caller/grade-call.ts` does not give `completed`.
- A turn check fails: a claimed check with no tool call, markdown, or a cancel with no confirmation.
- An earlier record has the same user texts, replies and tool calls.

A short text such as "Yes." is in many calls, so it does not drop a dialog alone.

The LLM judge is optional. It reads each reply that follows a tool result, and the build drops a dialog with a reply that is not faithful. The judge must not be a teacher of the records. This command uses the local server and is a step for a person:

```
pnpm -C packages/evals finetune build --judge --judge-model=qwen3-4b-instruct-2507
```

The split is by persona with a fixed seed. No persona is in the two parts. About 15% of the personas go to the validation part.

### 3. Validate the 2 files

Run the validator before each upload:

```
pnpm -C packages/evals finetune validate packages/evals/finetune/data/dataset/train.jsonl
pnpm -C packages/evals finetune validate packages/evals/finetune/data/dataset/validation.jsonl
```

The exit code is 1 for a fault, and the output gives the line number of the first fault. The validator reads the roles, the IDs of tool calls and results, the arguments and the tool names.

### 4. Read the dataset card

Read `dataset-card.md`. Make sure that each behavior has dialogs. If a behavior has too few dialogs, run step 1 again with more samples.

### 5. Upload and train on Kaggle

1. Make a private Kaggle dataset. Add the 2 JSONL files, the dataset card, and `train.py` and `requirements.txt` of `packages/evals/finetune-kaggle`.
2. Make a notebook with a T4 GPU and with internet access on.
3. Run the 2 commands of [the README of the script](../packages/evals/finetune-kaggle/README.md#run).
4. Download the GGUF file to `D:/llm/models`.

**The training script was not run.** Its parameter names agree with the documentation of the versions in its README. The profile `laptop-1.7b` trains `Qwen/Qwen3-1.7B` on a GPU with 4 GB of video memory (estimate, not measured).

### 6. Measure the model

1. Start `llama-server` with the flags of [llm-failover.md](llm-failover.md), section 8. Replace the model file with the new GGUF file. Keep `--jinja`.
2. Set `LOCAL_LLM_BASE_URL` in the shell.
3. Run the eval:

```
pnpm -C packages/evals finetune eval --cold-runs=20
```

The command first sends one request that needs a tool call. If the server gives no structured tool call, the command stops with exit code 1. The usual cause is a wrong chat template.

The command then runs the set `agent-tools` two times: with the full prompt and with the student prompt. If a scenario has no help search or no action tool, the 2 prompts have no text about that tool. The set has 30 tool-call cases in 17 scenarios. With `--set=conversation`, it runs 63 tool-call cases in 40 scenarios. For each prompt, it prints these values:

- the pass rate of the tool-call cases, with n;
- the median and the p90 of the time to the first token, with n;
- the same times for requests with no prompt cache, with n;
- the prompt tokens from the usage data of the server, with n.

The times count only text replies. The adapter gives a tool call only when the call is complete, so a tool call shows no first-token time.

4. Run the same command with the GGUF file of the base model. Keep the 2 outputs.

For `Qwen/Qwen3-1.7B` and its fine-tune, add the flag `--reasoning off` to `llama-server`. This model can think, and the eval limit of 128 tokens has no room for the thinking text. `Qwen/Qwen3-4B-Instruct-2507` does not think, so it does not need the flag.

## Adoption gate

Use the new model only if the 2 conditions are true:

1. With the student prompt, the pass rate of the new model is not lower than that of the base model with the full prompt. Compare the 2 sets, `agent-tools` (n = 30 turns) and `conversation` (n = 63 turns).
2. The median time to the first token with the student prompt and no prompt cache is 900 ms or less (n = 20 requests).

The present measurement of the base model used the full prompt. It gave 35 of 42 correct tool turns (n = 42 turns), and 498.2 ms for a cold first token (median, n = 20 turns). See [llm-failover.md](llm-failover.md), section 8. That test was a different set of turns, so do not compare its pass rate with the eval of step 6.

A model that passes the gate does not change the live chain by itself. The student prompt is not in the server runtime. To use it in a live call is a new task.

## Known limits

- In the dataset, each user message has a context line with the time before it. In a live request, only the last user message has this line.
- All personas use the caller kinds of the evals, so many callers are impatient or change the subject.
- The confirmation words of the dataset are few, because the runtime accepts only a clear yes.
