// Pinned facts of the Smart Turn v3.2 model file. This module has no I/O and does not load the runtime.
// Source: spikes/smart-turn/model.ts (PR #50). smart-turn-files.test.ts compares each pin with that file.
// Licence of the model: BSD-2-Clause.
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SMART_TURN_MODEL_NAME = "Smart Turn v3.2";
export const SMART_TURN_MODEL_FILE = "smart-turn-v3.2-cpu.onnx";
export const SMART_TURN_MODEL_REPO = "pipecat-ai/smart-turn-v3";
export const SMART_TURN_MODEL_REVISION = "f766f81d3cfdf7737ac64aad813d91bbfd56bf93";
export const SMART_TURN_MODEL_URL =
  "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx";
export const SMART_TURN_MODEL_SHA256 = "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f";
/** The size of the model file in bytes. */
export const SMART_TURN_MODEL_BYTES = 8679182;
export const SMART_TURN_LICENCE = "BSD-2-Clause";

/** The input tensor: float32 log-mel features, [batch, 80 mel bins, 800 frames]. The adapter uses a batch of 1. */
export const SMART_TURN_INPUT_NAME = "input_features";
export const SMART_TURN_INPUT_SHAPE: readonly [1, 80, 800] = Object.freeze([1, 80, 800] as const);

/** The output tensor: float32 [batch, 1]. Element 0 is the probability that the turn is complete. */
export const SMART_TURN_OUTPUT_NAME = "logits";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/** The absolute repo root: apps/server/src/adapters/turn-detector is 5 folders below it. */
export const SMART_TURN_REPO_ROOT: string = path.resolve(moduleDir, "..", "..", "..", "..", "..");

/** apps/server/models/smart-turn/smart-turn-v3.2-cpu.onnx. .gitignore and .dockerignore list apps/server/models/. */
export const DEFAULT_SMART_TURN_MODEL_PATH: string = path.join(
  SMART_TURN_REPO_ROOT,
  "apps",
  "server",
  "models",
  "smart-turn",
  SMART_TURN_MODEL_FILE,
);

/** The command that downloads the model file. Run it in the repo root. */
export const SMART_TURN_DOWNLOAD_COMMAND = "pnpm -C apps/server model:smart-turn";

/**
 * Gives the absolute path of the model file for a SMART_TURN_MODEL_PATH value.
 * No value, an empty value or spaces only give DEFAULT_SMART_TURN_MODEL_PATH.
 * The function trims the value. A relative value is relative to the repo root.
 */
export function resolveSmartTurnModelPath(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return DEFAULT_SMART_TURN_MODEL_PATH;
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(SMART_TURN_REPO_ROOT, trimmed);
}
