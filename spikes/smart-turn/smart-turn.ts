// The Smart Turn model session on onnxruntime-node. Only this file and download-model.ts import the runtime.
// The session options are the options of the reference code (inference.py), with 1 intra-op thread.
import * as ort from "onnxruntime-node";
import { SMART_TURN_INPUT_NAME, SMART_TURN_INPUT_SHAPE, SMART_TURN_OUTPUT_NAME } from "./model.js";

export interface SmartTurnSession {
  /** Gives the probability that the turn is complete: element 0 of the output `logits`. */
  infer(features: Float32Array): Promise<number>;
  close(): Promise<void>;
}

const FEATURE_COUNT = SMART_TURN_INPUT_SHAPE[1] * SMART_TURN_INPUT_SHAPE[2];

export async function createSmartTurnSession(modelPath: string): Promise<SmartTurnSession> {
  const session = await ort.InferenceSession.create(modelPath, {
    executionMode: "sequential",
    interOpNumThreads: 1,
    intraOpNumThreads: 1,
    graphOptimizationLevel: "all",
  });
  const inputs = [...session.inputNames];
  const outputs = [...session.outputNames];
  if (inputs.length !== 1 || inputs[0] !== SMART_TURN_INPUT_NAME || outputs.length !== 1 || outputs[0] !== SMART_TURN_OUTPUT_NAME) {
    await session.release();
    throw new Error(
      `The model has the inputs ${JSON.stringify(inputs)} and the outputs ${JSON.stringify(outputs)}, ` +
        `not ["${SMART_TURN_INPUT_NAME}"] and ["${SMART_TURN_OUTPUT_NAME}"].`,
    );
  }

  return {
    async infer(features: Float32Array): Promise<number> {
      if (features.length !== FEATURE_COUNT) {
        throw new Error(`The features have ${features.length} values, not ${FEATURE_COUNT}.`);
      }
      const input = new ort.Tensor("float32", features, [...SMART_TURN_INPUT_SHAPE]);
      const result = await session.run({ [SMART_TURN_INPUT_NAME]: input });
      const logits = result[SMART_TURN_OUTPUT_NAME];
      const value = logits?.data[0];
      if (typeof value !== "number") {
        throw new Error(`The output ${SMART_TURN_OUTPUT_NAME} has no number at element 0.`);
      }
      return value;
    },
    async close(): Promise<void> {
      await session.release();
    },
  };
}
