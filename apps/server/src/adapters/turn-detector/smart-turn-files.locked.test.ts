// Locked test of subtask S1 (run 20261228-1511-smartturn). The verifier wrote it before the code.
// The pins of the Smart Turn model and the path of the model file. The test reads the text of
// spikes/smart-turn/model.ts, so the pins of the server and of the spike stay equal.
// No network, no model file, no write. No test changes process.env.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadSmartTurnModelPath } from "../factory.js";
import {
  DEFAULT_SMART_TURN_MODEL_PATH,
  resolveSmartTurnModelPath,
  SMART_TURN_DOWNLOAD_COMMAND,
  SMART_TURN_INPUT_NAME,
  SMART_TURN_INPUT_SHAPE,
  SMART_TURN_LICENCE,
  SMART_TURN_MODEL_BYTES,
  SMART_TURN_MODEL_FILE,
  SMART_TURN_MODEL_NAME,
  SMART_TURN_MODEL_REPO,
  SMART_TURN_MODEL_REVISION,
  SMART_TURN_MODEL_SHA256,
  SMART_TURN_MODEL_URL,
  SMART_TURN_OUTPUT_NAME,
  SMART_TURN_REPO_ROOT,
} from "./smart-turn-files.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
/** apps/server/src/adapters/turn-detector -> the repo root (5 folders up). */
const repoRoot = path.resolve(testDir, "..", "..", "..", "..", "..");
const spikeText = readFileSync(path.join(repoRoot, "spikes", "smart-turn", "model.ts"), "utf8");

/** The literal of `export const NAME... = <literal>;` in the spike file. The literal can start on the next line. */
function spikeLiteral(name: string): string {
  const match = new RegExp(`export const ${name}\\b[^=]*=\\s*([^;]+);`).exec(spikeText);
  if (match === null) throw new Error(`spikes/smart-turn/model.ts has no export const ${name}`);
  return match[1]!.trim();
}
function spikeString(name: string): string {
  return JSON.parse(spikeLiteral(name)) as string;
}

describe("the Smart Turn pins are equal to spikes/smart-turn/model.ts", () => {
  it("each string pin and the size pin are equal to the spike text", () => {
    expect(SMART_TURN_MODEL_NAME).toBe(spikeString("SMART_TURN_MODEL_NAME"));
    expect(SMART_TURN_MODEL_FILE).toBe(spikeString("SMART_TURN_MODEL_FILE"));
    expect(SMART_TURN_MODEL_REPO).toBe(spikeString("SMART_TURN_MODEL_REPO"));
    expect(SMART_TURN_MODEL_REVISION).toBe(spikeString("SMART_TURN_MODEL_REVISION"));
    expect(SMART_TURN_MODEL_URL).toBe(spikeString("SMART_TURN_MODEL_URL"));
    expect(SMART_TURN_MODEL_SHA256).toBe(spikeString("SMART_TURN_MODEL_SHA256"));
    expect(SMART_TURN_MODEL_BYTES).toBe(Number(spikeLiteral("SMART_TURN_MODEL_BYTES")));
    expect(SMART_TURN_LICENCE).toBe(spikeString("SMART_TURN_LICENCE"));
    expect(SMART_TURN_INPUT_NAME).toBe(spikeString("SMART_TURN_INPUT_NAME"));
    expect(SMART_TURN_OUTPUT_NAME).toBe(spikeString("SMART_TURN_OUTPUT_NAME"));
  });

  it("the input shape is equal to the spike text", () => {
    expect([...SMART_TURN_INPUT_SHAPE]).toEqual(JSON.parse(spikeLiteral("SMART_TURN_INPUT_SHAPE")) as number[]);
    expect([...SMART_TURN_INPUT_SHAPE]).toEqual([1, 80, 800]);
  });

  it("the pins have the values of the task", () => {
    expect(SMART_TURN_MODEL_FILE).toBe("smart-turn-v3.2-cpu.onnx");
    expect(SMART_TURN_MODEL_REVISION).toBe("f766f81d3cfdf7737ac64aad813d91bbfd56bf93");
    expect(SMART_TURN_MODEL_SHA256).toBe("2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f");
    expect(SMART_TURN_MODEL_BYTES).toBe(8679182);
    expect(SMART_TURN_LICENCE).toBe("BSD-2-Clause");
    expect(SMART_TURN_MODEL_URL).toBe(
      `https://huggingface.co/${SMART_TURN_MODEL_REPO}/resolve/${SMART_TURN_MODEL_REVISION}/${SMART_TURN_MODEL_FILE}`,
    );
  });
});

describe("the default path of the Smart Turn model file", () => {
  it("SMART_TURN_REPO_ROOT is the repo root", () => {
    expect(SMART_TURN_REPO_ROOT).toBe(repoRoot);
    expect(existsSync(path.join(SMART_TURN_REPO_ROOT, "pnpm-workspace.yaml"))).toBe(true);
  });

  it("DEFAULT_SMART_TURN_MODEL_PATH is apps/server/models/smart-turn/smart-turn-v3.2-cpu.onnx below the repo root", () => {
    expect(DEFAULT_SMART_TURN_MODEL_PATH).toBe(path.join(repoRoot, "apps", "server", "models", "smart-turn", "smart-turn-v3.2-cpu.onnx"));
    expect(path.isAbsolute(DEFAULT_SMART_TURN_MODEL_PATH)).toBe(true);
  });

  it("the download command runs from the repo root", () => {
    expect(SMART_TURN_DOWNLOAD_COMMAND).toBe("pnpm -C apps/server model:smart-turn");
  });
});

describe("resolveSmartTurnModelPath", () => {
  it("gives the default path for no value, an empty value and spaces", () => {
    expect(resolveSmartTurnModelPath(undefined)).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
    expect(resolveSmartTurnModelPath("")).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
    expect(resolveSmartTurnModelPath("   ")).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
  });

  it("resolves a relative value from the repo root, after a trim", () => {
    expect(resolveSmartTurnModelPath("x/model.onnx")).toBe(path.resolve(repoRoot, "x/model.onnx"));
    expect(resolveSmartTurnModelPath("  x/model.onnx  ")).toBe(path.resolve(repoRoot, "x/model.onnx"));
  });

  it("keeps an absolute value", () => {
    const absolute = path.resolve(repoRoot, "..", "elsewhere", "m.onnx");
    expect(resolveSmartTurnModelPath(absolute)).toBe(path.resolve(absolute));
    expect(resolveSmartTurnModelPath(` ${absolute} `)).toBe(path.resolve(absolute));
  });
});

describe("loadSmartTurnModelPath of the factory", () => {
  it("reads SMART_TURN_MODEL_PATH of the env object", () => {
    expect(loadSmartTurnModelPath({})).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
    expect(loadSmartTurnModelPath({ SMART_TURN_MODEL_PATH: "" })).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
    expect(loadSmartTurnModelPath({ SMART_TURN_MODEL_PATH: "  " })).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
    expect(loadSmartTurnModelPath({ SMART_TURN_MODEL_PATH: "x/model.onnx" })).toBe(path.resolve(SMART_TURN_REPO_ROOT, "x/model.onnx"));
    const absolute = path.resolve(repoRoot, "..", "elsewhere", "m.onnx");
    expect(loadSmartTurnModelPath({ SMART_TURN_MODEL_PATH: absolute })).toBe(absolute);
  });

  it("does not read another variable", () => {
    expect(loadSmartTurnModelPath({ TURN_DETECTOR: "smart-turn", SMART_TURN_MODEL: "x/model.onnx" })).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
  });
});
