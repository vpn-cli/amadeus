// Tests of the command line of scripts/smart-turn-exit-check.ts in the test process. They start no
// child process and need no model file. The run with the real model is the check of a person or of the
// verifier: `pnpm -C apps/server exec tsx scripts/smart-turn-exit-check.ts --mode=close` from the repo root.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  runSmartTurnExitCheckCli,
  SMART_TURN_EXIT_END_LINE,
  SMART_TURN_EXIT_FAILED,
  SMART_TURN_EXIT_MODEL_ABSENT,
  SMART_TURN_EXIT_OK,
  SMART_TURN_EXIT_USAGE,
} from "./smart-turn-exit-check.js";

function io(env: Record<string, string | undefined> = {}): {
  readonly out: string[];
  readonly err: string[];
  readonly value: Parameters<typeof runSmartTurnExitCheckCli>[1];
} {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, value: { stdout: (text) => out.push(text), stderr: (text) => err.push(text), env } };
}

function lines(chunks: readonly string[]): string[] {
  return chunks
    .join("")
    .split("\n")
    .filter((line) => line.trim() !== "");
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-exit-check-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("runSmartTurnExitCheckCli", () => {
  it("--help prints the usage and exits 0", async () => {
    const t = io();
    expect(await runSmartTurnExitCheckCli(["--help"], t.value)).toBe(SMART_TURN_EXIT_OK);
    expect(t.out.join("")).toContain("--mode=close|no-close");
    expect(t.err).toEqual([]);
  });

  it.each([
    ["no option", []],
    ["a wrong mode", ["--mode=open"]],
    ["an unknown option", ["--mode=close", "--fast"]],
    ["--model-path with no --child", ["--mode=close", "--model-path=x.onnx"]],
    ["--child with no --model-path", ["--child", "--mode=close"]],
    ["--child with an empty --model-path", ["--child", "--mode=close", "--model-path="]],
  ])("a usage error (%s) exits 2", async (_name, argv) => {
    const t = io();
    expect(await runSmartTurnExitCheckCli(argv, t.value)).toBe(SMART_TURN_EXIT_USAGE);
    expect(t.err.join("")).toMatch(/^smart-turn-exit-check: /);
    expect(t.err.join("")).toContain("Usage:");
  });

  it("with no file at SMART_TURN_MODEL_PATH, it prints the absent path and exits 3", async () => {
    const absent = path.join(dir, "absent", "smart-turn-v3.2-cpu.onnx");
    const t = io({ SMART_TURN_MODEL_PATH: absent });
    expect(await runSmartTurnExitCheckCli(["--mode=no-close"], t.value)).toBe(SMART_TURN_EXIT_MODEL_ABSENT);
    expect(lines(t.out)).toEqual([`smart-turn-exit-check: model absent ${absent}`]);
  });

  it.each(["close", "no-close"])(
    "the child (mode %s) with a model file that fails its check prints the error, then the end line as its last line, and exits 1",
    async (mode) => {
      const file = path.join(dir, `bad-${mode}.onnx`);
      await writeFile(file, new Uint8Array(16));
      const t = io();
      expect(await runSmartTurnExitCheckCli(["--child", `--mode=${mode}`, `--model-path=${file}`], t.value)).toBe(
        SMART_TURN_EXIT_FAILED,
      );
      const out = lines(t.out);
      expect(out[0]).toBe(`smart-turn-exit-check: child error: The Smart Turn model file ${file} has 16 bytes, not 8679182 bytes.`);
      expect(out.at(-1)).toBe(SMART_TURN_EXIT_END_LINE);
      expect(out).toHaveLength(2);
    },
  );
});
