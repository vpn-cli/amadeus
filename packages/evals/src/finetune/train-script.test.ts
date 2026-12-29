import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The training script needs a GPU, so these tests read it as text. They do not show that it runs. */
const read = (name: string): string =>
  readFileSync(new URL(`../../finetune-kaggle/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const script = read("train.py");
const readme = read("README.md");
const requirements = read("requirements.txt");
const profile = (name: string): string => new RegExp(`"${name}": \\{([\\s\\S]*?)\\n    \\},`).exec(script)?.[1] ?? "";

describe("finetune-kaggle/train.py", () => {
  it("trains only on the assistant text with the TRL trainer", () => {
    expect(script).toContain("from trl import SFTConfig, SFTTrainer");
    expect(script).toContain("assistant_only_loss=True");
    expect(script).toContain("check_label_mask(trainer, tokenizer, train_rows[0])\n    trainer.train()");
  });

  it("uses the Apache-2.0 base model with fp16 on Kaggle", () => {
    expect(profile("kaggle-4b")).toContain('"model": "Qwen/Qwen3-4B-Instruct-2507"');
    expect(profile("kaggle-4b")).toContain('"fp16": True');
    expect(profile("kaggle-4b")).toContain('"bf16": False');
    expect(script).toContain('default="kaggle-4b"');
  });

  it("has a profile for a laptop with Qwen3-1.7B", () => {
    expect(profile("laptop-1.7b")).toContain('"model": "Qwen/Qwen3-1.7B"');
    expect(profile("laptop-1.7b")).toContain('"batch_size": 1');
  });

  it("has a LoRA rank of 16 or less", () => {
    const rank = Number(/^LORA_RANK = (\d+)$/m.exec(script)?.[1]);
    expect(rank).toBeGreaterThan(0);
    expect(rank).toBeLessThanOrEqual(16);
    expect(script).toContain("r=LORA_RANK,");
  });

  it("exports a q4_k_m GGUF file with the chat template of the base model", () => {
    expect(script).toMatch(
      /tokenizer\.chat_template = base_template\n {4}model\.save_pretrained_gguf\(args\.out, tokenizer, quantization_method="q4_k_m"\)/,
    );
  });

  it("reads the 2 files that finetune build writes", () => {
    expect(script).toContain('"train.jsonl"');
    expect(script).toContain('"validation.jsonl"');
  });

  it("uses no code of Unsloth Studio, and no key", () => {
    expect(script).not.toMatch(/studio|token=|api_key/i);
  });

  it("names the same versions in the script, the README and the requirements", () => {
    for (const [name, version] of [["unsloth", "2026.12.17"], ["trl", "1.20.0"]] as const) {
      expect(requirements).toContain(`${name}==${version}\n`);
      expect(readme).toContain(`| ${name} | ${version} |`);
      expect(script).toContain(`${name} ${version}`);
    }
    expect(readme).toContain("This script was not run.");
  });
});
