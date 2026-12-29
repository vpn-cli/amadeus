"""Fine-tune a small open-weight agent model with LoRA, and export a GGUF file.

Input: train.jsonl and validation.jsonl of `finetune build`. The steps are in docs/fine-tune.md.
Unsloth (the Apache-2.0 core) loads the model and exports it. TRL trains it.
Versions of this script: unsloth 2026.12.17, trl 1.20.0, datasets 4.7.0 to 5.2.0.
"""

import argparse
import json
import os
import sys
from pathlib import Path

# One GPU only. Kaggle gives 2 T4 cards, but this script does not use more than one.
os.environ.setdefault("CUDA_VISIBLE_DEVICES", "0")

LORA_RANK = 16
SEED = 20261229

PROFILES = {
    # Kaggle T4, 16 GB. A T4 has no bf16.
    "kaggle-4b": {
        "model": "Qwen/Qwen3-4B-Instruct-2507",
        "max_length": 4096,
        "fp16": True,
        "bf16": False,
        "batch_size": 2,
        "gradient_accumulation_steps": 4,
        "template_kwargs": {},
    },
    # A laptop GPU with 4 GB. This model can think, so the template turns this off.
    "laptop-1.7b": {
        "model": "Qwen/Qwen3-1.7B",
        "max_length": 2048,
        "fp16": False,
        "bf16": True,
        "batch_size": 1,
        "gradient_accumulation_steps": 8,
        "template_kwargs": {"enable_thinking": False},
    },
}


def read_rows(path, template_kwargs):
    with open(path, encoding="utf-8") as file:
        rows = [json.loads(line) for line in file if line.strip()]
    if not rows:
        sys.exit(f"{path} has no rows.")
    if template_kwargs:
        rows = [{**row, "chat_template_kwargs": template_kwargs} for row in rows]
    return rows


def check_lengths(rows, tokenizer, max_length, template_kwargs):
    """Stops if a row is too long. The trainer cuts such a row, and then the last reply is lost."""
    for number, row in enumerate(rows, start=1):
        text = tokenizer.apply_chat_template(
            row["messages"], tools=row["tools"], tokenize=False, **template_kwargs
        )
        length = len(tokenizer(text, add_special_tokens=False)["input_ids"])
        if length > max_length:
            sys.exit(f"Row {number} has {length} tokens. The limit is {max_length}.")


def check_label_mask(trainer, tokenizer, row):
    """Stops if the loss does not use exactly the text of the assistant in the first row."""
    batch = trainer.data_collator([trainer.train_dataset[0]])
    labels = batch["labels"][0].tolist()
    trained = tokenizer.decode([label for label in labels if label != -100])
    last_reply = row["messages"][-1]["content"]
    if last_reply not in trained:
        sys.exit("The label mask does not have the last assistant reply. Training did not start.")
    # A short user text such as "Yes" can be in a reply, so the user check reads the role marker.
    for marker in ("<|im_start|>system", "<|im_start|>user", "<tool_response>"):
        if marker in trained:
            sys.exit(f"The label mask has the marker {marker}. Training did not start.")
    for message in row["messages"]:
        if message["role"] in ("system", "tool") and message["content"] in trained:
            sys.exit(f"The label mask has a {message['role']} message. Training did not start.")
    print(f"Label mask: {sum(label != -100 for label in labels)} of {len(labels)} tokens are assistant text.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", required=True, help="the folder with train.jsonl and validation.jsonl")
    parser.add_argument("--out", default="amadeus-agent", help="the output folder")
    parser.add_argument("--profile", choices=sorted(PROFILES), default="kaggle-4b")
    parser.add_argument("--epochs", type=float, default=2)
    args = parser.parse_args()
    profile = PROFILES[args.profile]

    # Unsloth must be the first import of the training libraries.
    from unsloth import FastLanguageModel
    from datasets import Dataset
    from transformers import AutoTokenizer
    from trl import SFTConfig, SFTTrainer

    model, tokenizer = FastLanguageModel.from_pretrained(
        model_name=profile["model"],
        max_seq_length=profile["max_length"],
        load_in_4bit=True,
    )
    # The template of the base model. TRL knows it and makes the assistant mask from it.
    base_template = AutoTokenizer.from_pretrained(profile["model"]).chat_template
    tokenizer.chat_template = base_template

    model = FastLanguageModel.get_peft_model(
        model,
        r=LORA_RANK,
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
        lora_alpha=LORA_RANK,
        lora_dropout=0,
        bias="none",
        use_gradient_checkpointing="unsloth",
        random_state=SEED,
    )

    data = Path(args.data)
    train_rows = read_rows(data / "train.jsonl", profile["template_kwargs"])
    validation_rows = read_rows(data / "validation.jsonl", profile["template_kwargs"])
    check_lengths(train_rows + validation_rows, tokenizer, profile["max_length"], profile["template_kwargs"])

    trainer = SFTTrainer(
        model=model,
        processing_class=tokenizer,
        # The tools have different arguments. With no JSON type, each call gets the keys of all tools.
        train_dataset=Dataset.from_list(train_rows, on_mixed_types="use_json"),
        eval_dataset=Dataset.from_list(validation_rows, on_mixed_types="use_json"),
        args=SFTConfig(
            output_dir=str(Path(args.out) / "checkpoints"),
            assistant_only_loss=True,
            max_length=profile["max_length"],
            packing=False,
            per_device_train_batch_size=profile["batch_size"],
            per_device_eval_batch_size=1,
            gradient_accumulation_steps=profile["gradient_accumulation_steps"],
            num_train_epochs=args.epochs,
            learning_rate=2e-4,
            warmup_steps=5,
            optim="adamw_8bit",
            weight_decay=0.01,
            fp16=profile["fp16"],
            bf16=profile["bf16"],
            logging_steps=5,
            eval_strategy="epoch",
            save_strategy="epoch",
            save_total_limit=1,
            seed=SEED,
            report_to="none",
        ),
    )
    check_label_mask(trainer, tokenizer, train_rows[0])
    trainer.train()

    # TRL can put its training template on the tokenizer. The GGUF file must have the base template.
    tokenizer.chat_template = base_template
    model.save_pretrained_gguf(args.out, tokenizer, quantization_method="q4_k_m")
    print(f"The GGUF file is in the folder {args.out}_gguf.")


if __name__ == "__main__":
    main()
