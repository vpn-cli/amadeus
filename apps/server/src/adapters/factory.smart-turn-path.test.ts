// loadSmartTurnModelPath of the factory reads SMART_TURN_MODEL_PATH from an env object.
// Each test gives its own env object. No test changes process.env.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadSmartTurnModelPath } from "./factory.js";
import { DEFAULT_SMART_TURN_MODEL_PATH, SMART_TURN_REPO_ROOT } from "./turn-detector/smart-turn-files.js";

describe("loadSmartTurnModelPath", () => {
  it("gives the default path when the env object has no SMART_TURN_MODEL_PATH key", () => {
    expect(loadSmartTurnModelPath({})).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
    expect(loadSmartTurnModelPath({ SMART_TURN_MODEL_PATH: undefined })).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
  });

  it('gives the default path for ""', () => {
    expect(loadSmartTurnModelPath({ SMART_TURN_MODEL_PATH: "" })).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
  });

  it('gives the default path for "  " (spaces only)', () => {
    expect(loadSmartTurnModelPath({ SMART_TURN_MODEL_PATH: "  " })).toBe(DEFAULT_SMART_TURN_MODEL_PATH);
  });

  it('resolves "x/model.onnx" from the repo root', () => {
    expect(loadSmartTurnModelPath({ SMART_TURN_MODEL_PATH: "x/model.onnx" })).toBe(
      path.resolve(SMART_TURN_REPO_ROOT, "x/model.onnx"),
    );
  });

  it("keeps an absolute path", () => {
    const absolute = path.resolve(SMART_TURN_REPO_ROOT, "..", "models", "smart-turn-v3.2-cpu.onnx");
    expect(loadSmartTurnModelPath({ SMART_TURN_MODEL_PATH: absolute })).toBe(absolute);
  });

  it("reads no other variable", () => {
    expect(loadSmartTurnModelPath({ TURN_DETECTOR: "smart-turn", SMART_TURN_MODEL: "x/model.onnx" })).toBe(
      DEFAULT_SMART_TURN_MODEL_PATH,
    );
  });

  it("gives an absolute path that ends with the pinned file name by default", () => {
    const value = loadSmartTurnModelPath({});
    expect(path.isAbsolute(value)).toBe(true);
    expect(path.basename(value)).toBe("smart-turn-v3.2-cpu.onnx");
    expect(path.relative(SMART_TURN_REPO_ROOT, value).split(path.sep)).toEqual([
      "apps",
      "server",
      "models",
      "smart-turn",
      "smart-turn-v3.2-cpu.onnx",
    ]);
  });
});
