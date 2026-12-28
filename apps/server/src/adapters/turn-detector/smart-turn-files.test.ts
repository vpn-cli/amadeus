// The pins of the Smart Turn model file and the resolution of its path.
// The test reads spikes/smart-turn/model.ts as text, so the pins of the server and of the spike stay equal.
// No network, no model file and no write.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SMART_TURN_MODEL_PATH,
  resolveSmartTurnModelPath,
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
const repoRoot = path.resolve(testDir, "../../../../..");
const spikeModelPath = path.join(repoRoot, "spikes", "smart-turn", "model.ts");
const spikeText = readFileSync(spikeModelPath, "utf8");

/**
 * The text of the value of `export const <name> ... = <value>;` in spikes/smart-turn/model.ts.
 * The value can start on the line after `=` (SMART_TURN_MODEL_URL does).
 */
function spikeValue(name: string): string {
  const match = new RegExp(`^export const ${name}\\b[^=]*=\\s*([\\s\\S]*?);\\s*$`, "m").exec(spikeText);
  if (match?.[1] === undefined) throw new Error(`spikes/smart-turn/model.ts has no export const ${name}`);
  return match[1].trim();
}

describe("spikeValue", () => {
  it("finds a value on the line after the = sign", () => {
    expect(spikeText).toMatch(/export const SMART_TURN_MODEL_URL =\r?\n\s+"https:/);
    expect(spikeValue("SMART_TURN_MODEL_URL").startsWith('"https://huggingface.co/')).toBe(true);
  });

  it("throws for a name that the spike file does not export", () => {
    expect(() => spikeValue("NO_SUCH_PIN")).toThrow("has no export const NO_SUCH_PIN");
  });
});

describe("the 11 Smart Turn pins are equal to spikes/smart-turn/model.ts", () => {
  const stringPins: ReadonlyArray<readonly [string, string]> = [
    ["SMART_TURN_MODEL_NAME", SMART_TURN_MODEL_NAME],
    ["SMART_TURN_MODEL_FILE", SMART_TURN_MODEL_FILE],
    ["SMART_TURN_MODEL_REPO", SMART_TURN_MODEL_REPO],
    ["SMART_TURN_MODEL_REVISION", SMART_TURN_MODEL_REVISION],
    ["SMART_TURN_MODEL_URL", SMART_TURN_MODEL_URL],
    ["SMART_TURN_MODEL_SHA256", SMART_TURN_MODEL_SHA256],
    ["SMART_TURN_LICENCE", SMART_TURN_LICENCE],
    ["SMART_TURN_INPUT_NAME", SMART_TURN_INPUT_NAME],
    ["SMART_TURN_OUTPUT_NAME", SMART_TURN_OUTPUT_NAME],
  ];

  it.each(stringPins)("%s is equal to the spike string", (name, value) => {
    expect(value).toBe(JSON.parse(spikeValue(name)) as string);
  });

  it("SMART_TURN_MODEL_BYTES is equal to the spike number", () => {
    expect(SMART_TURN_MODEL_BYTES).toBe(Number(spikeValue("SMART_TURN_MODEL_BYTES")));
    expect(SMART_TURN_MODEL_BYTES).toBe(8679182);
  });

  it("SMART_TURN_INPUT_SHAPE is equal to the spike shape", () => {
    expect([...SMART_TURN_INPUT_SHAPE]).toEqual(JSON.parse(spikeValue("SMART_TURN_INPUT_SHAPE")) as number[]);
    expect([...SMART_TURN_INPUT_SHAPE]).toEqual([1, 80, 800]);
    expect(Object.isFrozen(SMART_TURN_INPUT_SHAPE)).toBe(true);
  });

  it("the URL is the pinned file of the pinned repo at the pinned commit", () => {
    expect(SMART_TURN_MODEL_URL).toBe(
      `https://huggingface.co/${SMART_TURN_MODEL_REPO}/resolve/${SMART_TURN_MODEL_REVISION}/${SMART_TURN_MODEL_FILE}`,
    );
    expect(SMART_TURN_MODEL_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the default path of the model file", () => {
  it("SMART_TURN_REPO_ROOT is the repo root and DEFAULT_SMART_TURN_MODEL_PATH is below apps/server/models/smart-turn", () => {
    expect(SMART_TURN_REPO_ROOT).toBe(repoRoot);
    expect(DEFAULT_SMART_TURN_MODEL_PATH).toBe(
      path.join(repoRoot, "apps", "server", "models", "smart-turn", "smart-turn-v3.2-cpu.onnx"),
    );
  });
});

describe("resolveSmartTurnModelPath", () => {
  it("gives the default path for undefined", () => {
    expect(resolveSmartTurnModelPath(undefined)).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
  });

  it('gives the default path for ""', () => {
    expect(resolveSmartTurnModelPath("")).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
  });

  it('gives the default path for "   " (spaces only)', () => {
    expect(resolveSmartTurnModelPath("   ")).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
  });

  it("resolves a relative value from the repo root, after a trim", () => {
    expect(resolveSmartTurnModelPath("x/model.onnx")).toBe(path.resolve(repoRoot, "x/model.onnx"));
    expect(resolveSmartTurnModelPath(" models/../y.onnx ")).toBe(path.resolve(repoRoot, "y.onnx"));
  });

  it("keeps an absolute value, after a trim", () => {
    const absolute = path.resolve(repoRoot, "..", "other-folder", "smart-turn.onnx");
    expect(resolveSmartTurnModelPath(absolute)).toBe(absolute);
    expect(resolveSmartTurnModelPath(`  ${absolute}  `)).toBe(absolute);
  });
});
