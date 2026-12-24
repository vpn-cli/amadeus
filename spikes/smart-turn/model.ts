// Pinned facts of the Smart Turn model. This module has no I/O.
// Sources: spikes/smart-turn/README.md, section "Model facts".
import { resolve } from "node:path";

export const SMART_TURN_MODEL_NAME = "Smart Turn v3.2";
export const SMART_TURN_MODEL_FILE = "smart-turn-v3.2-cpu.onnx";
export const SMART_TURN_MODEL_REPO = "pipecat-ai/smart-turn-v3";
export const SMART_TURN_MODEL_REVISION = "f766f81d3cfdf7737ac64aad813d91bbfd56bf93";
export const SMART_TURN_MODEL_URL =
  "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx";
export const SMART_TURN_MODEL_SHA256 = "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f";
export const SMART_TURN_MODEL_BYTES = 8679182;
export const SMART_TURN_LICENCE = "BSD-2-Clause";

/** The input tensor: float32 log-mel features, [batch, 80 mel bins, 800 frames]. The spike uses a batch of 1. */
export const SMART_TURN_INPUT_NAME = "input_features";
export const SMART_TURN_INPUT_SHAPE: readonly [1, 80, 800] = [1, 80, 800];

/** The output tensor: float32 [batch, 1]. The reference code reads it as a sigmoid probability. */
export const SMART_TURN_OUTPUT_NAME = "logits";

/** The model file below the spike folder. The folder out/ is not in git. */
export const DEFAULT_MODEL_PATH: string = resolve(import.meta.dirname, "out", SMART_TURN_MODEL_FILE);
